# WP5 / WP6 Engineering Handover

- **Programme Stage**: End of **WP4** -> Handover to **WP5** (Deep Modularization, Persistence Migration & CI/CD Unification) and **WP6** (Live Infrastructure Verification, Staging/Production Cutover & P3 Sign-Off)
- **Repository**: `beresdowds-afk/CurriculumServer-`
- **Local Working Branch**: `chore/wp4-post-wp3-readiness` (base `d0f9fab2795029c2a9b0a81da19b7b9835209655`)
- **Production Readiness Status**: **`NOT_VERIFIED_FOR_PRODUCTION`** (`6 PASS`, `0 FAIL`, `0 BLOCKED`, `9 NOT_VERIFIED` — `productionSignOffEligible: false`)

---

## 1. Completed in WP1–WP4 (Do Not Reopen or Regress)

- **WP1 / WP1.1 / WP2 / WP3 / WP3 Targeted Hardening** (verified intact in `d0f9fab` and preserved):
  - `npm run lint` & `npm run typecheck`: `0` errors.
  - ESLint: `0` errors across all `742` files.
  - `server/` production `--strictNullChecks`: `0` errors.
  - Migration engine-level advisory-locked checksum preflight (`server/db/migrations.ts`) + deterministic payment concurrency protection (`server/billing/paymentIdempotency.test.ts`).
  - Prembly institutional legal verification mandatory / individual KYC deferred, CS-SCME-only credentials, `PREMBLY_LIVE_VERIFIED=false`.
- **WP4 Additions (uncommitted on `chore/wp4-post-wp3-readiness`)**:
  - `src/` `--strictNullChecks`: reduced `2 -> 0` (`InstallShareModal.tsx`, `src/db/pool.ts`).
  - ESLint warnings: reduced `3,138 -> 3,119` (`unknown` `1 -> 0`, `react-hooks/exhaustive-deps` `28 -> 13`, `no-explicit-any` `1,948 -> 1,945`).
  - `.github/workflows/ci.yml`: added explicit `npm run typecheck` and `npm run lint:eslint` gates in `software-validation`.
  - `package.json`: added reproducible `npm run test:coverage` script (Node 22 V8 coverage, zero new dependencies).
  - `server/security/durablePersistenceGuard.ts`: fail-closed production persistence guard (`DurablePersistenceUnavailableError`, `httpStatus: 503`, code `DURABLE_PERSISTENCE_UNAVAILABLE`) wired into `CommercialPlatformEngine`, `commercialRoutes`, `BillingRemediationEngine`, `PaygServiceBillingEngine`, `ProductionHardeningEngine`, `InstanceLifecycleManager`, `ServerAcademicPersistenceEngine`, and `ServerAuditLedger`. `server/commercial/commercialRoutes.ts` explicitly maps the error to HTTP `503`, whereas existing generic `catch` handlers in `server.ts` for `InstanceLifecycleManager` (`lines 8173–8305`) and `ServerAcademicPersistenceEngine` (`line 1512`) currently fail closed with HTTP `400` (consistent HTTP `503` route mapping tracked for WP5).
  - `server/wp4IntegrationAndPersistence.test.ts`: `9` automated regression tests (`837` total tests: `812` pass, `0` fail, `25` live-PG skipped).
  - Six WP4 evidence reports in `docs/remediation/`.

---

## 2. Intentionally Untouched in WP4 (Scoped for WP5)

1. **Root `server.ts` Strict-Null Debt (`176` errors) & Monolith Decomposition**:
   - `server.ts` (8,814 lines) has `176` `--strictNullChecks` errors, `135` ESLint warnings, and `0%` direct in-process unit test coverage.
   - **WP5 Action**: Incrementally extract cohesive route routers out of `server.ts`, eliminate `176` strict-null errors, remove hardcoded AI Studio fallback preview URLs in `/api/domains/diagnose` (`server.ts:1057–1075`), and add route-level integration tests.
2. **Test Suite Strict-Null Debt (`202` errors in `server/` test files)**:
   - Resolve the `199` strict-null errors in `server/**/*.test.ts` and `3` in `server/securityHardeningTests.ts` / `server/serverAuditLedgerTests.ts` before proposing global `strictNullChecks: true` in `tsconfig.json`.
3. **Remaining ESLint Warning Backlog (`3,119` warnings)**:
   - `13` remaining `react-hooks/exhaustive-deps` warnings in stateful UI components (`CBTExamKiosk.tsx`, `GlobalPageNavigator.tsx`, `LessonPlanModal.tsx`, `Principal2FAGate.tsx`, `SchoolPublicPortal.tsx`, etc.) — remediate alongside component interaction tests.
   - `529` production `server/` warnings (highest concentration: `csiime/ledgerRepository.ts`, `authorization/centralOwnershipService.ts`, `hr/hrManagementService.ts`, `bursary/bursaryService.ts`, `cbt/cbtLockdownService.ts`).
   - `1,612` `src/` warnings and `817` test warnings — introduce a ratchet/max-warnings ceiling in CI once reduced.
4. **Durable PostgreSQL/GCS Replacement for Local JSON Persistence Stores**:
   - WP4 prevents silent production data loss by failing closed with `DurablePersistenceUnavailableError` on local JSON writes in `CommercialPlatformEngine`, `BillingRemediationEngine`, `PaygServiceBillingEngine`, `ProductionHardeningEngine`, `InstanceLifecycleManager`, and `ServerAcademicPersistenceEngine` (mapped to HTTP `503` in `server/commercial/commercialRoutes.ts`; existing generic `catch` handlers in `server.ts` for `InstanceLifecycleManager` and `ServerAcademicPersistenceEngine` currently return HTTP `400` while remaining fail-closed).
   - **WP5 Action**: Migrate active production commercial/billing/lifecycle/academic/homepage/NERDC stores to PostgreSQL (Supabase default / Cloud SQL standalone) + GCS, standardize HTTP `503` mapping and pre-throw in-memory state-mutation ordering for `InstanceLifecycleManager` and `ServerAcademicPersistenceEngine` routes in `server.ts` (and `ServerAuditLedger` / `ProductionHardeningEngine` where applicable), and isolate unit tests so `npm test` writes only to `os.tmpdir()` instead of mutating tracked files in `data/`.
5. **Cloud Build Single-Deployment-Authority Cutover for `unified-backend`**:
   - **Governance Conflict**: `deploy-unified-backend.yml` still retains a gated WIF `deploy` job because `cloudbuild.yaml` only handles `curriculum-server` and `curriculum-flow`.
   - **WP5/WP6 Action**:
     1. Add `_DEPLOY_TARGET=unified-backend` build, Artifact Registry digest capture, and Cloud Run deploy steps to `cloudbuild.yaml` (matching `backend-runtime` SA and `deploy/cloud-run/unified-backend-service.yaml`).
     2. Provision the Cloud Build trigger in GCP project `curious-subject-477114-e4` (`europe-west1`).
     3. Convert `.github/workflows/deploy-unified-backend.yml` to validation-only (matching `deploy-curriculum-server.yml` and `deploy-curriculum-flow.yml`) and update `server/releasePipelineGovernance.test.ts` accordingly.
6. **Coverage Threshold Enforcement & `unifiedApiClient.ts` Tests**:
   - Add automated contract tests for `src/services/unifiedApiClient.ts` (currently ~7% function coverage) and `server/billingPaymentsProxy.ts` OIDC/error branches.
   - Enable phased coverage floors in `.github/workflows/ci.yml` (`npm run test:coverage`).

---

## 3. Live Evidence Required Before Production Sign-Off (WP6 Gate)

All `9` `NOT_VERIFIED` checks in `scripts/verify-p3-production-readiness.ts` must transition to `PASS` with recorded operator evidence before production sign-off (`productionSignOffEligible: true`):

1. **GitHub Actions Full Green Run (Post-Push)**: Confirm fresh green runs of `CI` (both `software-validation` and `postgres-integration` on PG16), `Validate Curriculum Server`, `Validate Curriculum Flow`, `Provision PostgreSQL Databases` (ephemeral PG16 validation), and `Deploy Unified Backend` (validation job).
2. **`P3-01` (Live PIAM)**: Bind `CSIIME_PIAM_VERIFY_ENDPOINT` and `CSIIME_PIAM_API_TOKEN` via Secret Manager on `unified-backend` and verify live authenticated PIAM healthcheck.
3. **`P3-03`, `P3-04`, `P3-05` (Live GCP WIF, Deployer IAM, GitHub Environments)**: Execute `gcloud iam workload-identity-pools providers describe`, `gcloud projects get-iam-policy`, `gcloud iam service-accounts keys list` (`0` user-managed keys), and `gh api repos/beresdowds-afk/CurriculumServer-/environments/*`.
4. **`P3-07`, `P3-08`, `P3-09`, `P3-11` (Live PostgreSQL — Supabase Default / Cloud SQL Standalone)**: Run `npm run db:migrate:status` (confirming `82` migrations, zero checksum mismatches, Migration 060 `applied_verified`, Migration 063 applied), verify non-owner runtime role (`NOSUPERUSER`, `NOBYPASSRLS`, `authorization_context_keys` revoked), and execute `npm run test:postgres:acceptance` + authenticated `/api/v1/sync/push` -> `/api/v1/sync/poll` roundtrip.
5. **`P3-10` (Live Custom Domain Proxy Routing)**: Probe `https://curriculumserver.com.ng/api/v1/health` and `https://curriculumflow.com.ng/api/v1/health` plus strict CORS rejection from unauthorized origins on deployed Cloud Run revisions.
6. **Controlled External Integration Activation (Separate Approval Only)**: Keep `BILLING_PAYMENTS_LIVE_ENABLED=false` and `PREMBLY_LIVE_VERIFIED=false` until dedicated sandbox verification, CS-SCME credential registration, and explicit operator release approval are completed.
