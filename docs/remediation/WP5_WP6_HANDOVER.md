# WP5 / WP6 Engineering Handover

- **Programme Stage**: **WP5 Remediation Accepted** & **WP6 Implementation Complete (Ready for Human Review)** -> Handover to **Live Infrastructure Verification, Staging/Production Cutover & P3 Sign-Off**
- **Repository**: `beresdowds-afk/CurriculumServer-` (`europe-west1`, GCP project `curious-subject-477114-e4`)
- **Authoritative Provenance**:
  - Original Programme Baseline: `d0f9fab2795029c2a9b0a81da19b7b9835209655`
  - Reported GitHub `origin/main`: `6c6062e01f6048bdb7d01f79fe4f51f70e6ba206` (contains WP4 + WP5 Wave-1 squashed)
  - Historical Local WP4 Commit: `86f7635c6ac8bf2dd777b6903918beb672db1bd6` (unpushed; `.git/` absent in restored AI Studio workspace and not reconstructed)
- **Independent Classifications**:
  1. WP5 Remediation: **`WP5 REMEDIATION COMPLETE — ACCEPTANCE GATE PASSED`**
  2. WP6 Implementation: **`WP6 IMPLEMENTATION COMPLETE — READY FOR HUMAN REVIEW`**
  3. Production Readiness: **`PRODUCTION READINESS NOT VERIFIED`** (`6 PASS`, `0 FAIL`, `0 BLOCKED`, `9 NOT_VERIFIED`, `productionSignOffEligible: false`)

---

## 1. Completed in WP1–WP6 (Do Not Reopen or Regress)

- **WP1–WP4**: `npm run typecheck` (`0` errors), ESLint (`0` errors), `src/` `--strictNullChecks` (`0` errors), advisory-locked migration checksum preflight, deterministic payment concurrency protection, Prembly institutional legal verification policy (`PREMBLY_LIVE_VERIFIED=false`), `npm run test:coverage`, and `server/security/durablePersistenceGuard.ts`.
- **WP5 + WP5 Post-Implementation Remediation (Gate Passed)**:
  - Complete test filesystem isolation (`10` managers + `CmagDeliveryEngine` + `16` test suites under `os.tmpdir()`; `data/` byte-for-byte immutable across `253` files).
  - Fail-closed durable persistence enforcement across all `14` engines & managers in `NODE_ENV=production` with upfront guards before state mutation.
  - Consistent safe HTTP `503` error mapping (`server/security/httpErrorMapper.ts`) wired across commercial, homepage, audit, governance, and global Express error boundaries, with full sensitive-token/connection-string redaction (`redaction tests` verified in `server/wp5PersistenceAndHttpErrors.test.ts`).
  - Nonblocking CMAG messaging usage bridge with structured reconciliation signals.
  - Corrected WP5 documentation provenance (`WP5_POST_IMPLEMENTATION_REMEDIATION_REPORT.md` + updated WP5 reports).
- **WP6 Implementation (Complete — Ready for Human Review)**:
  - **Workstream G — PostgreSQL-Backed Durable Persistence (All `7` Core Engines)**:
    - Additive, forward-only, Supabase-compatible Migration `083_durable_engine_state_and_idempotency.sql` (`FORCE ROW LEVEL SECURITY` + `anon`/`authenticated`/`PUBLIC` revocations).
    - Shared `server/db/durableEngineStateRepository.ts` reusing `selectDatabaseProviderForDeployment` from `server/db/adapters/databaseAdapter.ts`.
    - Wired PostgreSQL durability (`attachPostgresPool`, `hydrateFromPostgres`, `persistToPostgresNow`, `flushPendingDurableWrites`) onto `CommercialPlatformEngine`, `BillingRemediationEngine`, `PaygServiceBillingEngine`, `ProductionHardeningEngine`, `InstanceLifecycleManager`, and `ServerAcademicPersistenceEngine` alongside `ServerAuditLedger`, with startup hydration and graceful shutdown flush in `server.ts`.
    - Verified via `server/wp6DurablePersistence.test.ts` (`5/5 PASS`) and `npm run test:migrations:static` (`PASS`, `83` migrations, `supabaseCompatible: true`).
  - **Workstream H — Container & Test Hygiene**:
    - Hardened `.dockerignore` (excluding `public/assets/aistudio`, `**/*.test.*`, `**/*.spec.*`, `artifacts`, `test-results`, `*.tgz`, `.DS_Store`, `Thumbs.db`) and verified all `5` Dockerfiles (`COPY` allowlists, `npm ci --omit=dev`, `USER node`) via automated test in `server/releasePipelineGovernance.test.ts`.
  - **Workstream I — Cloud Build Governance for `unified-backend`**:
    - Extended `cloudbuild.yaml` with `_DEPLOY_TARGET=unified-backend` (canonical `_BACKEND_RUNTIME_SA`, privileged/deployer SA rejection, `typecheck`/`lint:eslint`/`test:migrations:static`/security suite gates, immutable `@sha256:` digest deploy, `/healthz`/`/api/health`/`/` API-only probes, sibling-service isolation, `DEPLOYMENT_AUDIT_RECORD`) while preserving fail-closed `_DEPLOY_TARGET: UNSET` and keeping `.github/workflows/deploy-unified-backend.yml` intact pending cutover.
    - Verified via `server/releasePipelineGovernance.test.ts` (`10/10 PASS`).
  - **Workstream J — TypeScript & ESLint Backlog Reduction**:
    - Eliminated **100% of production `--strictNullChecks` errors** (`server.ts`: `176 -> 0`; total repo: `378 -> 202`, `-46.6%`).
    - Reduced ESLint warnings (`3,093 -> 3,072`, `0` errors, `0` warnings across all `10` WP6 TS files, `0` `eslint-disable` comments added).
  - **Verification Gate**:
    - `npm run typecheck`: `0` errors; `npm run lint:eslint`: `0` errors (`3,072` warnings); `npm run test:migrations:static`: `PASS` (`83` migrations).
    - Full `npm test`: `857` tests (`13` suites): `832` pass, `0` fail, `25` live-PG skipped; `data/` SHA-256 diff = `0` across `253` files.
    - Full `npm run test:coverage`: `857` tests (`832` pass, `0` fail, `25` skipped); `56.44%` lines, `64.07%` branches, `44.74%` functions; `data/` SHA-256 diff = `0`.
    - `npm run build:all`: all `7` production artifacts built cleanly.
    - Five WP6 reports written in `docs/remediation/`: `WP6_IMPLEMENTATION_REPORT.md`, `WP6_DATABASE_PERSISTENCE_REPORT.md`, `WP6_CLOUD_BUILD_GOVERNANCE_REPORT.md`, `WP6_TESTING_AND_QUALITY_REPORT.md`, `WP6_LIVE_VERIFICATION_AND_READINESS_REPORT.md`.

---

## 2. Remaining Deferred Technical Backlog (Separate Post-WP6 Scopes)

1. **Legacy Secondary JSON Managers**: `CostGovernanceManager`, `InterSchoolTransferManager`, `ServerSchoolManager`, `SchoolGovernanceManager`, `CustomerOnboardingManager`, `ServerNerdcUpdateManager`, and `HomepageEngineManager` remain fail-closed (`503`) in production until migrated onto `DurableEngineStateRepository` if/when their production write endpoints are enabled.
2. **Test-Only Strict-Null Debt (`202` errors in `server/**/*.test.ts`) & ESLint Warning Ratchet (`3,072` warnings)**: Clear remaining test strict-null errors before flipping `strictNullChecks: true` globally in `tsconfig.json`, and introduce a CI `--max-warnings` ratchet.
3. **Root `server.ts` Modular Router Extraction**: Incrementally extract cohesive Express routers from `server.ts` and expand direct router + `unifiedApiClient.ts` contract test coverage.
4. **Cloud Build Single-Deployment-Authority Cutover PR**: After live Cloud Build `_DEPLOY_TARGET=unified-backend` verification succeeds in GCP, transition `.github/workflows/deploy-unified-backend.yml` to validation-only in a dedicated PR.

---

## 3. Mandatory Live Verification Commands Before Production Sign-Off

All `9` `NOT_VERIFIED` checks in `scripts/verify-p3-production-readiness.ts` must transition to `PASS` (`productionSignOffEligible: true`):

1. **Reconcile & Push Clean Review Branch** against `origin/main` (`6c6062e01f6048bdb7d01f79fe4f51f70e6ba206`) and confirm fresh green GitHub Actions runs (`CI`, `Validate Curriculum Server`, `Validate Curriculum Flow`, `Provision PostgreSQL Databases`, `Deploy Unified Backend`).
2. **Live PostgreSQL 16 (Supabase Default / Cloud SQL Standalone — `P3-07`, `P3-08`, `P3-09`, `P3-11`)**:
   - `npm run db:migrate && npm run db:migrate:status` (confirm `83` migrations including `060` `applied_verified`, `063`, `083`; zero checksum mismatches).
   - Verify non-owner runtime role (`NOSUPERUSER`, `NOBYPASSRLS`, `authorization_context_keys` & `anon`/`authenticated` revoked).
   - `DATABASE_URL=<runtime-url> TEST_DATABASE_URL=<pg16-test-url> npm test && npm run test:postgres:acceptance` (confirm all `25` live-PG tests PASS).
   - Execute authenticated `/api/v1/sync/push` -> `/api/v1/sync/poll` roundtrip.
3. **Live Docker Build Hygiene Check**:
   - Build all `5` Dockerfiles and verify zero `public/assets/aistudio` or `*.test.ts` files inside final container images.
4. **Live GCP WIF, Deployer IAM, GitHub Environments & Cloud Build Trigger (`P3-03`, `P3-04`, `P3-05`)**:
   - `gcloud iam workload-identity-pools providers describe github-actions-provider --project=curious-subject-477114-e4 --location=global --workload-identity-pool=github-actions-pool`
   - `scripts/verify-csiime-governed-readiness.sh --mode=production`
   - `gh api repos/beresdowds-afk/CurriculumServer-/environments/production` and `/environments/csiime-privileged-production`
   - Provision & validate Cloud Build trigger for `_DEPLOY_TARGET=unified-backend` in `europe-west1`.
5. **Live PIAM & Custom Domain Probes (`P3-01`, `P3-10`)**:
   - Bind `CSIIME_PIAM_VERIFY_ENDPOINT` and `CSIIME_PIAM_API_TOKEN` via Secret Manager and verify live `/healthz`, `/readyz`, `/api/v1/health/dependencies`.
   - Probe `https://curriculumserver.com.ng/api/v1/health` and `https://curriculumflow.com.ng/api/v1/health` plus unauthorized `Origin` CORS rejection.
   - Re-run `npx tsx scripts/verify-p3-production-readiness.ts --json` -> require `15 PASS`, `0 NOT_VERIFIED`, `productionSignOffEligible: true`.
6. **External Integration Gate (Separate Approval Only)**:
   - Keep `BILLING_PAYMENTS_LIVE_ENABLED=false` and `PREMBLY_LIVE_VERIFIED=false` until dedicated sandbox verification, CS-SCME credential registration, and explicit written release approval.
