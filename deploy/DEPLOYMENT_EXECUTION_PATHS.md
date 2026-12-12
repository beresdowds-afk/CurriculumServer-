# Authorized Deployment Execution Paths, Siamese Frontend Separation & Service Account Governance

**Project**: `curious-subject-477114-e4`  
**Region**: `europe-west1`  
**Repository**: `beresdowds-afk/CurriculumServer-`

> **Scope Note**: The Siamese frontend separation retired the legacy combined root landing-page entrypoint and transferred frontend production deployment authority exclusively to GCP Cloud Build. It did **not** redesign either landing page, redistribute features between Curriculum Server and Curriculum Flow, or alter backend APIs, database architecture, authentication, provisioning, or payment systems.

---

## 1. Former Combined Frontend Architecture (Retired)

Previously, the repository contained a legacy combined root SPA shell that bundled and switched between both applications from the repository root:

- **Retired entrypoints**: root `index.html`, `src/main.tsx`, `src/App.tsx` (floating "Monorepo Application Workspace Switcher" importing both `apps/curriculum-server/src/App.tsx` and `apps/curriculum-flow/src/App.tsx`).
- **Retired root build & PWA artifacts**: root `vite.config.ts` (`__CURRICULUM_APP_IDENTITY__ = null` outputting to root `dist/`), root `public/manifest.json`, root `public/sw.js`, and legacy `package.json` root `vite build` / `vite preview` scripts.
- **Retired backend frontend-serving fallback**: `server.ts` previously mounted Vite dev middleware in non-production mode and served `dist/index.html` as a catch-all fallback when `UNIFIED_BACKEND_API_ONLY !== 'true'`.
- **Retired combined-shell domain switching**: `src/services/domainRouter.ts` previously fell back to root hash-route tables and `localStorage('cs_active_app')` switching between Server and Flow.

All of the above have been retired so the legacy combined landing page can never act as an active entrypoint or accidental fallback.

---

## 2. Two Independent Frontend Applications & Entrypoints

| Application | Cloud Run Service | Public Domains | Independent Entrypoint | Vite Config & Build Outputs | Canonical Runtime Service Account |
|---|---|---|---|---|---|
| **Curriculum Server** (`curriculum_server`) | `curriculum-server` | `https://curriculumserver.com.ng`, `https://www.curriculumserver.com.ng` | `apps/curriculum-server/index.html` -> `apps/curriculum-server/src/main.tsx` -> `apps/curriculum-server/src/App.tsx` | `vite.server.config.ts` -> `dist/server-app/` (`assets/curriculum-server-*.js`) + `dist/server-runtime/index.cjs` | `cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| **Curriculum Flow** (`curriculum_flow`) | `curriculum-flow` | `https://curriculumflow.com.ng`, `https://www.curriculumflow.com.ng`, `<tenant>.curriculumflow.com.ng` | `apps/curriculum-flow/index.html` -> `apps/curriculum-flow/src/main.tsx` -> `apps/curriculum-flow/src/App.tsx` | `vite.flow.config.ts` -> `dist/flow-app/` (`assets/curriculum-flow-*.js`) + `dist/flow-runtime/index.cjs` | `cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |
| **Unified Backend** (`unified-backend`) | `unified-backend` | Internal/API upstream (`UNIFIED_BACKEND_URL`) | `server.ts` (strictly API-only) | `npm run build:backend` -> `dist/server.cjs` + `src/db/migrations/` | `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` |

---

## 3. Retained Shared Dependencies & Backend Relationships

### Retained Shared Frontend Libraries (`SHARED_REQUIRED`)
Both independent applications intentionally continue to import shared UI components, types, services, styles, and static brand assets from the monorepo without duplication or feature rewrite:
- `src/components/*`, `src/services/*` (including `unifiedApiClient.ts` and `domainRouter.ts`), `src/data/*`, `src/types*`, `src/index.css`
- `packages/shared-types/*`
- `public/curriculumserver-logo.svg`, `public/curriculumflow-logo.svg`, `public/favicon.svg`, `public/icon*.svg`, `public/assets/*`
- Root dependency lockfile (`package.json`, `package-lock.json`, `tsconfig.json`)

### Preserved Frontend-to-Backend Relationships
- Both `apps/curriculum-server/server.ts` and `apps/curriculum-flow/server.ts` retain their SSRF-safe reverse proxy (`server/security/frontendBackendProxy.ts`) forwarding `/api/*` requests to `UNIFIED_BACKEND_URL` (`https://unified-backend-797788066041.europe-west1.run.app`), preserving `Authorization`, `Cookie`, `Set-Cookie`, `X-Tenant-ID`, `X-Application-Instance-ID`, `X-Correlation-ID`, `Idempotency-Key`, and 3xx OAuth `Location` headers.
- Both frontends continue to use `src/services/unifiedApiClient.ts` for Central IAM Google SSO, cross-surface handoff, tenant provisioning, school operations, and platform administration.
- `server.ts` operates strictly in API-only mode (serving `/api/*`, `/healthz`, `/livez`, `/readyz`, and JSON alive status on `/`) with zero frontend static/Vite fallback.

---

## 4. Independent Build Paths

### Curriculum Server Build Path
```text
apps/curriculum-server/index.html + apps/curriculum-server/src/main.tsx
  -> npm run build:server (vite.server.config.ts -> dist/server-app/)
  -> npm run build:server:runtime (esbuild apps/curriculum-server/server.ts -> dist/server-runtime/index.cjs)
  -> apps/curriculum-server/Dockerfile (asserts ! test -e dist/flow-app)
  -> europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-server:<COMMIT_SHA> (@sha256:...)
  -> Cloud Run service: curriculum-server (cs-frontend-runtime@...)
```

### Curriculum Flow Build Path
```text
apps/curriculum-flow/index.html + apps/curriculum-flow/src/main.tsx
  -> npm run build:flow (vite.flow.config.ts -> dist/flow-app/)
  -> npm run build:flow:runtime (esbuild apps/curriculum-flow/server.ts -> dist/flow-runtime/index.cjs)
  -> apps/curriculum-flow/Dockerfile (asserts ! test -e dist/server-app)
  -> europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry/curriculum-flow:<COMMIT_SHA> (@sha256:...)
  -> Cloud Run service: curriculum-flow (cf-frontend-runtime@...)
```

---

## 5. Authorized Execution Paths & Deployment Authority

| Execution Path | Role & Trigger Mode | Identity | Scope |
|---|---|---|---|
| `cloudbuild.yaml` (via existing documented GCP Cloud Build triggers) | **Exclusive frontend production deployment authority** (`_DEPLOY_TARGET=curriculum-server`, `_DEPLOY_TARGET=curriculum-flow`, or coordinated `both` with `_COORDINATED_BOTH_APPROVAL=CONFIRMED_COORDINATED_DEPLOY`) | Existing Cloud Build deployer service account configured on the existing GCP trigger | Enforces full 40-char `$COMMIT_SHA`, rejects `IMMUTABLE_COMMIT_TAG_CONFLICT`, builds and pushes only the requested Dockerfile, resolves and deploys strictly by `@sha256:` digest, enforces canonical runtime SA (`cs-frontend-runtime` / `cf-frontend-runtime`), verifies `/healthz` + `/` non-contamination + cross-service independence, and logs `DEPLOYMENT_AUDIT_RECORD`. |
| `.github/workflows/deploy-curriculum-server.yml` | **Validation-only** (`pull_request`, `push` on `main` Server paths, `workflow_dispatch`) | GitHub Actions runner (`contents: read` only; zero GCP credentials) | Runs `npm ci`, `npm run lint`, canonical manifest SA check, `test:separation`, landing-page tests, isolated `build:server` + `build:server:runtime`, and Dockerfile dry-run. Cannot push images or deploy to Cloud Run. |
| `.github/workflows/deploy-curriculum-flow.yml` | **Validation-only** (`pull_request`, `push` on `main` Flow paths, `workflow_dispatch`) | GitHub Actions runner (`contents: read` only; zero GCP credentials) | Runs `npm ci`, `npm run lint`, canonical manifest SA check, `test:separation`, landing-page tests, isolated `build:flow` + `build:flow:runtime`, and Dockerfile dry-run. Cannot push images or deploy to Cloud Run. |
| `.github/workflows/deploy-unified-backend.yml` | **Unchanged** backend CI/CD (`pull_request` validate-only; gated `main` / `workflow_dispatch` deploy) | `curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com` via WIF | Builds, tests, pushes, deploys, and verifies **only** `unified-backend` using immutable `@sha256:` digest and `backend-runtime` SA. |
| `.github/workflows/ci.yml` | **Unchanged** repository-wide software & ephemeral PostgreSQL CI | GitHub Actions runner (GCP-independent) | Typecheck, static migrations, unit/security tests, P3 readiness, separated `build:all`, and ephemeral Postgres 16 acceptance. |

### Anti-Race & Immutability Guarantees
1. **Single Frontend Deployment Authority**: GitHub Actions holds zero GCP frontend deployment permissions/jobs, eliminating dual-pipeline races with GCP Cloud Build.
2. **Cloud Build Fail-Closed Default**: `cloudbuild.yaml` defaults `_DEPLOY_TARGET` to `UNSET`, so any misconfigured trigger fails immediately before building or deploying.
3. **Immutable Image References**: `:latest` is banned across Dockerfiles, GitHub Actions, and `cloudbuild.yaml`. Full 40-char commit SHAs are validated, pre-existing conflicting tags fail closed (`IMMUTABLE_COMMIT_TAG_CONFLICT`), and Cloud Run deploys strictly by verified `@sha256:` digest.
4. **Runtime Identity Separation**: `cs-frontend-runtime` (`curriculum-server`), `cf-frontend-runtime` (`curriculum-flow`), and `backend-runtime` (`unified-backend`) remain distinct; legacy `vertex-express` and `curriculum-ci-deployer` are explicitly rejected as frontend runtime identities.

---

## 6. Existing GCP Cloud Build Triggers & Required Live GCP Verification (No Live Changes Performed)

This repository does **not** hardcode live GCP trigger UUIDs, and no live GCP API calls were executed during this repository remediation. Before cutting over live traffic, verify the existing Cloud Build triggers in project `curious-subject-477114-e4` (`global` and `europe-west1`) using the read-only inventory script (`bash scripts/verify-gcp-domain-separation.sh`) and confirm:

1. **Curriculum Server trigger** (existing trigger connected to `beresdowds-afk/CurriculumServer-`, branch `main`):
   - Configuration path: `cloudbuild.yaml`
   - Substitution variable: `_DEPLOY_TARGET=curriculum-server`
   - Substitutions preserve `_PROJECT_ID=curious-subject-477114-e4`, `_REGION=europe-west1`, `_REPOSITORY=curriculum-registry`, `_SERVER_SERVICE=curriculum-server`, `_SERVER_RUNTIME_SA=cs-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`
   - Included files filter (if desired on existing trigger): `apps/curriculum-server/**`, `vite.server.config.ts`, `server/security/frontendBackendProxy.ts`, `src/**`, `packages/**`, `public/**`, `package.json`, `package-lock.json`, `tsconfig.json`, `cloudbuild.yaml`
2. **Curriculum Flow trigger** (existing trigger connected to `beresdowds-afk/CurriculumServer-`, branch `main`):
   - Configuration path: `cloudbuild.yaml`
   - Substitution variable: `_DEPLOY_TARGET=curriculum-flow`
   - Substitutions preserve `_PROJECT_ID=curious-subject-477114-e4`, `_REGION=europe-west1`, `_REPOSITORY=curriculum-registry`, `_FLOW_SERVICE=curriculum-flow`, `_FLOW_RUNTIME_SA=cf-frontend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`
   - Included files filter (if desired on existing trigger): `apps/curriculum-flow/**`, `vite.flow.config.ts`, `server/security/frontendBackendProxy.ts`, `src/**`, `packages/**`, `public/**`, `package.json`, `package-lock.json`, `tsconfig.json`, `cloudbuild.yaml`
3. **Artifact Registry tag immutability**: Verify whether `curriculum-registry` in `europe-west1` has repository-level immutable image tags enabled (separate controlled GCP check; `cloudbuild.yaml` enforces pre-push `IMMUTABLE_COMMIT_TAG_CONFLICT` validation in-pipeline as defense-in-depth).
4. **Legacy `vertex-express` preservation policy**: `vertex-express@curious-subject-477114-e4.iam.gserviceaccount.com` must **not** be disabled, deleted, or stripped of permissions prematurely until all separately tracked dependent impersonation workloads complete migration and receive final retirement approval.

---

## 7. Verification Evidence & Read-Only GCP Verification Commands

Functional preservation and separation are verified via:
- Independent clean builds (`npm run build:server && npm run build:server:runtime` and `npm run build:flow && npm run build:flow:runtime`) proving zero cross-contamination and zero reliance on retired root `index.html`, `src/main.tsx`, `src/App.tsx`, or `vite.config.ts`.
- Live HTTP runtime verification of compiled `dist/server-runtime/index.cjs`, `dist/flow-runtime/index.cjs`, and `dist/server.cjs` (`/healthz`, `/api/v1/identity`, `/`, deep-link SPA routing, `/api/v1/sync/status`, API 404 isolation).
- Automated regression suites: `npm run test:separation`, `npx tsx --test src/components/LandingPageFooterAndGenerator.test.tsx`, `npx tsx --test server/releasePipelineGovernance.test.ts`, `npx tsx --test server/p3SecurityIntegrity.test.ts`, `npx tsx scripts/verify-p3-production-readiness.ts --json`, `npm test`, and `npm run lint`.

Read-only live GCP verification commands (run from an authorized operator shell with `gcloud`):

```bash
bash scripts/verify-gcp-domain-separation.sh
bash scripts/verify-csiime-governed-readiness.sh --mode=production
```
