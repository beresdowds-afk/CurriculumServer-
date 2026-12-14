# WP4 Test & Coverage Baseline Report

- **Repository**: `beresdowds-afk/CurriculumServer-`
- **Branch**: `chore/wp4-post-wp3-readiness` (base `d0f9fab2795029c2a9b0a81da19b7b9835209655`)
- **Runtime & Tooling**: Node.js `v22.23.5` built-in test runner (`node:test`) + built-in V8 coverage (`--experimental-test-coverage`) + `tsx` (`^4.21.0`). **Zero new testing dependencies introduced.**

---

## 1. Reproducible Test & Coverage Commands

- **Standard Test Suite**:
  ```bash
  CONTROL_PLANE_SECRET=test-only-control-plane-context-key-32-chars NODE_ENV=test npm test
  ```
- **Reproducible Coverage Baseline (added in WP4 `package.json`)**:
  ```bash
  CONTROL_PLANE_SECRET=test-only-control-plane-context-key-32-chars NODE_ENV=test npm run test:coverage
  ```
  Underlying command: `node --import tsx --test --experimental-test-coverage --test-coverage-exclude='**/*.test.ts' --test-coverage-exclude='**/*.test.tsx' --test-coverage-exclude='**/node_modules/**' <test-files>`

> **Operational Note**: `CONTROL_PLANE_SECRET` (32+ chars) is required by tests exercising `billingPaymentsServer` / tenant context signing (matching `.github/workflows/ci.yml` lines 44–45). Running `paymentIdempotency.test.ts` without `CONTROL_PLANE_SECRET` causes HTTP 500 on payment initialization and stalls its concurrency barrier.

---

## 2. Full Test Suite Execution Results (Post-WP4)

| Metric | Value | Notes |
|---|---:|---|
| **Total Tests** | **`837`** | Includes `+9` new WP4 integration & persistence tests in `server/wp4IntegrationAndPersistence.test.ts`. |
| **Passed** | **`812`** | `100%` of executable offline tests passed. |
| **Failed** | **`0`** | Zero failures or regressions. |
| **Skipped** | **`25`** | Strictly live-PostgreSQL integration tests gated on `TEST_DATABASE_URL` (executed unconditionally in CI `postgres-integration` job on PostgreSQL 16). |
| **Cancelled / Todo** | **`0`** | None. |
| **Auxiliary Governance Suites** | **PASS** | `npm run test:migrations:static` (`82` migrations), `node --test scripts/piam-governance/*.test.mjs`, `npm run test:separation` (`22/22`), `LandingPageFooterAndGenerator.test.tsx` (`15/15`), `centralFirebaseArchitecture.test.ts` (PASS). |

---

## 3. Verified V8 Coverage Baseline (Loaded Production Files)

Measured via Node 22 built-in V8 LCOV instrumentation (`--test-reporter=lcov`) excluding `*.test.ts`, `*.test.tsx`, `*TestHelpers.ts`, `testHelpers/`, and `node_modules/`.

### 3.1 Overall Baseline Across Loaded Production Modules

| Scope | Loaded Prod Files | Line Coverage | Branch Coverage | Function Coverage |
|---|---:|---:|---:|---:|
| **All Loaded Production Files** | `352` | **55.89%** (`237,452 / 424,859`) | **63.25%** (`17,839 / 28,206`) | **43.99%** (`6,436 / 14,629`) |

*(Note: Node's V8 coverage reports files imported during test execution. Unimported production entrypoints such as root `server.ts` and legacy frontend UI files are NOT included in the `352` loaded files and are explicitly flagged in Section 4 below.)*

### 3.2 Coverage Breakdown Across Priority Architectural Areas

| Priority Area | Loaded Files | Line Coverage | Branch Coverage | Function Coverage | Key Coverage Strengths & Gaps |
|---|---:|---:|---:|---:|---|
| **1. Auth & Authorization** (`server/authorization/*`, `tenantTokenService`, `db/tenantContext`) | `15` | **84.85%** (`12,218 / 14,399`) | **62.32%** (`1,146 / 1,839`) | **82.11%** (`390 / 475`) | Strong RBAC & tenant token coverage; gaps in `centralOwnershipRoutes.ts` (~63.6% lines / 14.3% funcs), `platformAdminGoogleSsoService.ts` (~55.7% branches), and `siratAuthService.ts` (~78% lines). |
| **2. Tenant Isolation** (`db/tenantContext`, `instanceLifecycleManager`, `storageAndDatabaseManager`) | `3` | **90.18%** (`1,506 / 1,670`) | **61.18%** (`104 / 170`) | **87.30%** (`55 / 63`) | Improved from `87.04%` lines via WP4 persistence guard tests; `instanceLifecycleManager.ts` rollback/migration branches remain under-exercised (~37% branches). |
| **3. Provisioning** (`schoolProvisioning`, `tenantDatabaseProvisioner`, `gcpProvisioningEngine`, `customerOnboardingManager`, `cfipre/*`) | `10` | **87.51%** (`7,182 / 8,207`) | **75.55%** (`822 / 1,088`) | **73.99%** (`239 / 323`) | Gaps in `cfipre/routes.ts` (~55% lines / 15.6% funcs), `schoolProvisioning.ts` (~73.6% lines), and `tenantDatabaseProvisioner.ts` (~73.5% lines). |
| **4. Database Migrations** (`server/db/migrations.ts`) | `1` | **96.70%** (`381 / 394`) | **82.98%** (`78 / 94`) | **100.00%** (`23 / 23`) | Highest coverage in repo; preflight, checksum verification, lock acquisition, and dry-run paths thoroughly verified in WP3. |
| **5. Billing & Payments** (`server/billing/*`, `server/commercial/*`, `billingPayments*`, `paymentProviderProvisioning`) | `9` | **84.95%** (`12,309 / 14,489`) | **68.13%** (`1,026 / 1,506`) | **72.04%** (`420 / 583`) | Strong idempotency & commercial engine coverage; gaps in `billingPaymentsServer.ts` (~58% lines / 49% funcs — webhook/settlement edge branches), `billingPaymentsProxy.ts` (~33% branches on upstream error/OIDC paths), and `billingPaymentsProviders.ts` (~69.5% lines). |
| **6. Prembly Verification** (`server/verification/*`) | `8` | **76.17%** (`4,635 / 6,085`) | **67.03%** (`427 / 637`) | **60.52%** (`141 / 233`) | Gaps in `institutionalVerificationRepository.ts` (~42.1% lines — PG SQL branches require live DB) and `institutionalVerificationRoutes.ts` (~62.1% lines / 26.7% funcs). |
| **7. Service Auth, CORS & Proxy** (`server/security/*` incl. `durablePersistenceGuard.ts`) | `9` | **89.08%** (`5,173 / 5,807`) | **67.43%** (`592 / 878`) | **91.76%** (`167 / 182`) | High coverage across CORS, WIF/IAM governance, proxy, and new persistence guard; gaps in `p3ProductionReadiness.ts` live-check branches (~26.4% branches) and `frontendBackendProxy.ts` timeout/header branches (~54.9% branches). |
| **8. Persistence & Audit** (`serverAuditLedger`, `serverAcademicPersistence`, `productionHardeningEngine`, `sync/*`, `postgresAuditRepository`, `durablePersistenceGuard`) | `7` | **90.07%** (`3,726 / 4,137`) | **66.28%** (`289 / 436`) | **74.38%** (`119 / 160`) | WP4 brought `serverAcademicPersistence.ts` and `durablePersistenceGuard.ts` into active test coverage (`90.07%` lines across 7 files); `postgresAuditRepository.ts` live-PG paths still require `TEST_DATABASE_URL`. |
| **9. Frontend Integration** (`apps/*`, `domainRouter`, `unifiedApiClient`, `cipaApiClient`) | `6` | **69.21%** (`2,931 / 4,235`) | **70.56%** (`175 / 248`) | **28.62%** (`89 / 311`) | `domainRouter.ts` and standalone Express runtimes are well covered; `src/services/unifiedApiClient.ts` has very low function coverage (~7% funcs across 3,156 lines). |
| **10. Frontend Components** (`src/components/*` loaded) | `36` | **64.60%** (`17,735 / 27,453`) | **45.74%** (`419 / 916`) | **13.06%** (`161 / 1,233`) | Render-only SSR tests verify key views (`LandingPageFooterAndGenerator`, `CentralSchoolOwnershipConsole`, etc.), while interactive event handlers and non-imported UI components remain untested. |

---

## 4. Critical Uninstrumented & Low-Coverage Gaps

1. **Root `server.ts` (8,814 lines — 0% in-process coverage)**: Tested via compiled bundle subprocess smoke (`dist/server.cjs` in `releasePipelineGovernance.test.ts`), not imported in-process. Extracting route groups into modular routers (WP5) is prerequisite to direct route-level coverage.
2. **PostgreSQL Live Integration Paths (`25` tests skipped locally)**: `postgres.integration.test.ts`, `authorization.integration.test.ts`, `migrations061to064.integration.test.ts`, `schoolAdministration.integration.test.ts`, `securityRoutes.integration.test.ts`, and `scmeDurableOutbox.postgres.integration.test.ts` require live PostgreSQL 16 (covered in CI's `postgres-integration` job, not in offline dev runs).
3. **`src/services/unifiedApiClient.ts` (~7% function coverage)**: Central client SDK spanning 3,156 lines has minimal automated contract tests for error normalization, token refresh/clearing, and correlation-ID propagation.
4. **Legacy Local-File Persistence Modules**: `server/costGovernanceManager.ts`, `server/homepageEngineManager.ts`, `server/interSchoolTransferManager.ts`, `server/schoolGovernanceManager.ts`, `server/serverBackupService.ts`, and `server/serverSchoolManager.ts` lack automated durability/concurrency tests.

---

## 5. Recommended Coverage Thresholds (Phased Enforcement)

To avoid disruptive false failures while steadily raising engineering assurance, thresholds should be introduced in WP5 after CI captures 2–3 green runs with `npm run test:coverage`:

| Scope | Current Verified Baseline | Recommended WP5 Floor (Soft Gate -> Hard Gate) | Recommended WP6 Target |
|---|---:|---:|---:|
| **Critical Security, Migrations & Auth** (`server/db/migrations.ts`, `server/security/*`, `server/authorization/*`) | Lines `84.9%–96.7%` / Branches `62.3%–83.0%` | Lines `>= 80%` / Branches `>= 60%` | Lines `>= 88%` / Branches `>= 72%` |
| **Billing, Payments & Prembly Verification** (`server/billing/*`, `server/commercial/*`, `server/verification/*`) | Lines `76.2%–85.0%` / Branches `67.0%–68.1%` | Lines `>= 75%` / Branches `>= 62%` | Lines `>= 85%` / Branches `>= 72%` |
| **Overall Loaded Production Files** | Lines `55.89%` / Branches `63.25%` / Funcs `43.99%` | Lines `>= 55%` / Branches `>= 60%` / Funcs `>= 42%` | Lines `>= 68%` / Branches `>= 68%` / Funcs `>= 55%` |
