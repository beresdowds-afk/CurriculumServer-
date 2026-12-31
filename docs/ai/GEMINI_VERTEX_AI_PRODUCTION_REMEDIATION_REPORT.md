# Gemini / Vertex AI Production-Readiness Remediation Report

**Repository:** `beresdowds-afk/CurriculumServer-`
**GCP Project:** `curious-subject-477114-e4` (Project Number: `797788066041`)
**Primary Region:** `europe-west1`
**Runtime Source Identity:** `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`
**Dedicated Impersonated Gemini Identity:** `ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com`
**Report Date:** 2026-12-31

---

## 1. Executive Summary & Separate Readiness Verdicts

All repository-level code, schema, security, governance, quota, metering, and test deficiencies identified across the Central Gemini / Vertex AI infrastructure (`server/ai/`, `server.ts`, `scripts/`, `src/db/migrations/`, `server/db/readiness.ts`, `src/data/`) have been remediated without introducing any competing AI infrastructure, without exposing credentials to school instances or browsers, and without rewriting historical migrations.

Because this build container has no live GCP IAM access, no Cloud Run deployment runtime, and no live PostgreSQL 17 instance (`DATABASE_URL` unset), **live cloud and live database verification remain explicitly `BLOCKED`** until executed in `curious-subject-477114-e4`.

### Separate Readiness Verdicts

| Scope | Code & Automated Test Status | Live Production Status | Verdict |
| :--- | :--- | :--- | :--- |
| **A. Curriculum Server Platform AI** | `IMPLEMENTED` & `TESTED` (`43/43` runnable AI tests passing; `server.ts` `/api/admin/adc-diagnostic` fixed) | `BLOCKED` (awaiting live GCP IAM + Cloud Run deploy + Migrations `098`/`112`) | **CODE-READY / CONDITIONALLY READY PENDING LIVE CUTOVER** |
| **B. Curriculum Flow Platform AI** | `IMPLEMENTED` & `TESTED` (Central Gateway + Independent Teachers Suite `TEACHERS_SUITE` DB support in Migration `112`) | `BLOCKED` (awaiting live GCP IAM + Cloud Run deploy + Migrations `098`/`112`) | **CODE-READY / CONDITIONALLY READY PENDING LIVE CUTOVER** |
| **C. Individual Provisioned School-Instance AI** | `IMPLEMENTED` & `TESTED` (fail-closed activation, commercial cap clamping, subscription sync, Forced RLS, atomic quota, zero credentials) | `BLOCKED` (awaiting live PostgreSQL 17 `aiPostgresRlsAcceptance.test.ts` + live Vertex AI inference) | **CODE-READY / CONDITIONALLY READY PENDING LIVE CUTOVER** |
| **D. Central Gemini / Vertex AI Infrastructure** | `IMPLEMENTED` & `TESTED` (impersonation fail-closed, no prod API-key/ADC fallback, live platform governance wired) | `BLOCKED` (awaiting IAM least-privilege reconciliation + `verify-vertex-ai-production-auth.ts --live-inference`) | **NOT YET LIVE-VERIFIED — BLOCKED ON GCP CUTOVER** |
| **E. Overall AI Subsystem** | `IMPLEMENTED` & `TESTED` (all repository defects remediated; offline BigQuery Billing reconciliation explicitly `NOT IMPLEMENTED`) | `BLOCKED` (awaiting controlled production cutover runbook in Section 12) | **READY FOR STAGING / CONTROLLED PRODUCTION CUTOVER; NOT YET LIVE-VERIFIED** |

---

## 2. Preserved Centralized Architecture & Hard Boundaries

The single centralized AI Gateway (`server/ai/`) remains the sole AI execution plane:
- **Zero credential distribution:** Provisioned school instances, frontends (`src/`, `apps/curriculum-server`, `apps/curriculum-flow`), and end users never receive `GEMINI_API_KEY`, static JSON service-account keys, or Vertex AI IAM permissions (enforced statically by `impersonatedGeminiCredentials.test.ts` Test 10).
- **Single backend `GoogleGenAI` factory:** All backend Gemini modules (`server/ai/geminiProvider.ts`, `server/assessments/geminiAssessmentClient.ts`, `server/textbooks/textbookIllustrationService.ts`) resolve credentials exclusively via `defaultGeminiCredentialProvider` (enforced by Test 9).
- **Strict fail-closed production authentication:** Under `NODE_ENV=production` or `K_SERVICE`, `resolveGeminiAuthMode()` mandates `vertex_ai_impersonated` with the canonical Gemini target service account and `backend-runtime` source identity. Neither `GEMINI_API_KEY` nor direct ADC fallback is permitted.

---

## 3. Remediated Gap Register (Surgical Changes Completed)

| ID | Defect Discovered in Investigation | Surgical Remediation | Files Modified | Status |
| :--- | :--- | :--- | :--- | :--- |
| **G-01** | `verifyProductionAuthChain()` echoed `expectedSourceSa` instead of reporting the actual observed source identity | Resolved actual impersonation bundle (`getImpersonatedCredentials(env)`) and reported real `bundle.sourceServiceAccount` | `server/ai/impersonatedGeminiCredentials.ts` | `IMPLEMENTED`, `TESTED` |
| **G-02** | `/api/admin/adc-diagnostic` mapped `vertex_ai_impersonated` to `'UNCONFIGURED'` and printed legacy `GEMINI_API_KEY` text | Updated handler to report `VERTEX_AI_IMPERSONATED`, `impersonatedServiceAccount`, `productionMode`, and accurate impersonation diagnostics | `server.ts` | `IMPLEMENTED`, `TESTED` |
| **G-03** | Model registry omitted `gemini-4-neon` and `gemini-3.5-flash-lite` | Added `gemini-4-neon` (Gemini 4 sampling omission enforced) and `gemini-3.5-flash-lite` (`fast`) to `ALLOWED_GEMINI_MODELS` & `GEMINI_MODEL_REGISTRY` while keeping defaults unchanged | `server/ai/modelConfig.ts` | `IMPLEMENTED`, `TESTED` |
| **G-04** | `scripts/verify-vertex-ai-production-auth.ts` lacked negative API-key rejection, identity-chain match, and token TTL assertions | Added `apiKeyRejectedInProduction`, `identityChainVerified`, and `shortLivedTokenVerified` (`<= 3660s`) assertions before exit `0` | `scripts/verify-vertex-ai-production-auth.ts` | `IMPLEMENTED`, `TESTED` (fail-closed outside GCP) |
| **G-05** | `PostgresAiGatewayStore.getPlatformProviderConfig()` omitted `global_daily_request_limit` & `global_monthly_token_limit` and failed open on DB errors | Added both columns to `SELECT` & `PlatformRoutingGovernanceConfig`; forced `getPlatformProviderConfig()` & `isCapabilityEnabled()` to fail closed (`503 PROVIDER_UNAVAILABLE`) on DB error in production | `server/ai/router.ts`, `server/ai/usageMetering.ts` | `IMPLEMENTED`, `TESTED` |
| **G-06** | `CentralAiGatewayService.execute()` did not pass live `platformGlobalLimits` into `authorizeAndEnforceEntitlement()`, and `getUsageStats()` returned hardcoded `monthlyTokensUsed: 0` | Wired live `platformGlobalLimits` & `plannedModelId` into entitlement enforcement; updated `getUsageStats()` to query authentic `monthlyTokensUsed`, `estimatedCostUsd`, and `verifiedProviderCostUsd` | `server/ai/gatewayService.ts`, `server/ai/types.ts`, `server/ai/usageMetering.ts` | `IMPLEMENTED`, `TESTED` |
| **G-07** | Missing admin endpoints/service methods for school AI status inspection, commercial cap adjustment, and subscription-lifecycle reconciliation | Added `getSchoolAiStatus`, `updateSchoolCommercialTokenCap` (clamps school budgets + logs `school_commercial_cap_updated`), and `reconcileCommercialSubscriptionStatus` (auto-suspends on `suspended`/`expired`, revokes on `cancelled`/`revoked`), plus routes `GET .../status`, `PUT .../commercial-cap`, `POST .../reconcile-subscription` | `server/ai/schoolAiActivationService.ts`, `server/ai/advisorAndAdminService.ts`, `server/ai/advisorAndAdminRoutes.ts` | `IMPLEMENTED`, `TESTED` |
| **G-08** | `upsertSchoolAiConfig` lacked upfront bounds validation and permitted writes when `suspended`/`revoked`; `executeStudentTutor` lacked `activationState !== 'active'` check | Added upfront validation (`softCapPercent` `50..99`, `curriculumStandard`, `defaultModelTier`), blocked writes when `suspended`/`revoked`, and added `activationState !== 'active'` guard to `executeStudentTutor` | `server/ai/advisorAndAdminService.ts` | `IMPLEMENTED`, `TESTED` |
| **G-09** | Legacy AI tables (`ai_gateway_requests`, `ai_gateway_usage_metrics`, `ai_gateway_audit_events`) lacked `verified_authorization_context_kind() = 'tenant'` RLS hardening, lacked `'TEACHERS_SUITE'` in CHECK constraints, missed 3 capability seed rows, and retained default `PUBLIC` table grants | Created forward-only Migration `112` (`112_central_ai_rls_and_application_hardening.sql`) and registered it in `CANONICAL_MIGRATION_REGISTRY`; added Migration `098` tables to `server/db/readiness.ts` | `src/db/migrations/112_central_ai_rls_and_application_hardening.sql`, `packages/shared-types/src/canonicalMigrationRegistry.ts`, `server/db/readiness.ts` | `IMPLEMENTED`, `TESTED` (static) / `BLOCKED` (live PG) |
| **G-10** | `server/ai/aiPostgresRlsAcceptance.test.ts` had 4 latent SQL/contract bugs (wrong audit columns, missing `correlation_id`, 12 args instead of 11 to `reserve_ai_quota`, wrong `denial_reason` string) and omitted `control_plane` RLS verification | Corrected all 4 SQL/argument bugs, added `DELETE` immutability test, and added Forced RLS + tenant-invisibility checks on `control_plane.ai_platform_*` | `server/ai/aiPostgresRlsAcceptance.test.ts` | `IMPLEMENTED` / `BLOCKED` (live PG) |
| **G-11** | `promptOrchestrator.ts` missed role-tag injection (`<system>`, `### system instruction`), policy overrides, secret env var names, and large base64 data URI smuggling | Hardened `INJECTION_PATTERNS` to reject all four vectors fail-closed with `400 VALIDATION_ERROR` | `server/ai/promptOrchestrator.ts` | `IMPLEMENTED`, `TESTED` |
| **G-12** | Stale catalog & lifecycle copy referenced `GEMINI_API_KEY / Vertex AI ADC` and `docs/ai/AI_PLATFORM_ADMINISTRATION.md` listed stale `/api/platform/ai/provider-config` route paths | Updated `featureLifecycleService.ts`, `reusableFeatureCatalog.ts`, `canonicalSchoolFeatureCatalog.ts`, and all 8 docs to reflect exact mounted `/api/v1/platform/ai/*` routes and Vertex AI impersonation | `server/features/featureLifecycleService.ts`, `src/data/*.ts`, `docs/ai/*.md`, `docs/infrastructure/*.md` | `IMPLEMENTED`, `TESTED` |

---

## 4. Automated Test & Verification Evidence

| Check | Command | Result | Classification |
| :--- | :--- | :--- | :--- |
| Full AI Test Suite | `npx tsx --test server/ai/*.test.ts` | **43 passed, 0 failed, 2 skipped (`BLOCKED_NO_DATABASE_URL`)** | `TESTED` |
| Impersonation & Credential Boundary | `server/ai/impersonatedGeminiCredentials.test.ts` | **10/10 passed** (incl. single-factory check & zero frontend credential exposure) | `TESTED` |
| Central Gateway Core Suite | `server/ai/aiGateway.test.ts` | **13/13 passed** | `TESTED` |
| AI Advisor & Platform Admin | `server/ai/aiAdvisorAndAdmin.test.ts` | **2/2 passed** | `TESTED` |
| AI Production Readiness Suite | `server/ai/aiProductionReadiness.test.ts` | **18/18 passed** (incl. 6 new regression tests `A5`, `B3`, `B4 & E3`, `C2`, `D3`, `G1`) | `TESTED` |
| Downstream AI Capability Consumers | `server/textbooks/*.test.ts`, `server/assessments/*.test.ts`, `server/lessonPlanning/*.test.ts`, `server/remedial/*.test.ts`, `server/features/featureLifecycle.test.ts` | **All AI consumer tests passed** *(Note: 1 unrelated pre-existing test failed in `featureIntelligenceCompatibility.test.ts:321` for `school_administration` migration version 89)* | `TESTED` |
| Migration `112` Static Validation | `npx tsx scripts/verify-migrations-static.ts` | **Zero findings on `112_central_ai_rls_and_application_hardening.sql`** *(Note: unrelated pre-existing `110_tenant_safe_domain_lifecycle_hardening.sql` still fails static check outside AI scope)* | `TESTED` |
| Auth Verification Script (Sandbox) | `npx tsx scripts/verify-vertex-ai-production-auth.ts` | **Correctly failed closed (`EXIT_CODE=1`)** with `apiKeyRejectedInProduction: true`, `SOURCE_IDENTITY_MISMATCH`, `sourceServiceAccount: null` | `TESTED` (negative) / `BLOCKED` (live GCP) |
| Live PostgreSQL 17 RLS & Concurrency | `server/ai/aiPostgresRlsAcceptance.test.ts` | **Skipped (`BLOCKED_NO_DATABASE_URL`)** | `BLOCKED` |

---

## 5. Explicit Status Taxonomy Ledger

| Capability / Component | Classification | Rationale |
| :--- | :--- | :--- |
| Central AI Gateway & Vertex AI Impersonation Code | `IMPLEMENTED`, `TESTED` | Verified across `43/43` automated tests and negative sandbox script execution |
| Platform AI Admin Endpoints (`/api/v1/platform/ai/*`) & Live Fail-Closed Governance | `IMPLEMENTED`, `TESTED` | Verified including live emergency shutdown, global limits, model/capability toggles, and DB-outage fail-closed tests |
| School AI Activation, Commercial Cap Clamping & Subscription Reconciliation | `IMPLEMENTED`, `TESTED` | Verified idempotent activation, suspension, approval-gated restore, revocation, cap updates, and subscription sync |
| Forward-Only Migration `112` (`112_central_ai_rls_and_application_hardening.sql`) | `IMPLEMENTED`, `TESTED` (static), `BLOCKED` (apply/live-verify) | Registered in `CANONICAL_MIGRATION_REGISTRY` with zero static errors; not yet applied to live PostgreSQL 17 |
| Live GCP IAM Reconciliation (`curious-subject-477114-e4`) | `BLOCKED` | Zero live GCP mutations performed; read-only audit & reconciliation commands documented in `docs/infrastructure/GEMINI_VERTEX_AI_IAM_RECONCILIATION.md` |
| Live Cloud Run Deployment (`unified-backend`, `europe-west1`) | `BLOCKED` (`NOT DEPLOYED`) | Deployment not executed from sandbox |
| Live Vertex AI Inference Verification (`--live-inference`) | `BLOCKED` (`NOT LIVE-VERIFIED`) | Requires execution inside deployed `backend-runtime` Cloud Run container |
| Live PostgreSQL 17 RLS & Multi-Connection Quota Acceptance (`PG-RLS-1`, `PG-RLS-2`) | `BLOCKED` (`NOT LIVE-VERIFIED`) | Requires live PostgreSQL 17 with Migrations `098` & `112` applied |
| Offline Google Cloud Billing BigQuery Export Cost Reconciliation | `NOT IMPLEMENTED` | `verified_provider_cost_usd` remains honestly `NULL` at inference time; estimated cost is explicitly tagged `'estimated_from_model_pricing'` |

---

## 6. Controlled Production Cutover Runbook (Required Before Live Sign-Off)

1. **Pre-Cutover IAM Audit:** Execute read-only commands in `docs/infrastructure/GEMINI_VERTEX_AI_IAM_RECONCILIATION.md` Section 3 against `curious-subject-477114-e4`.
2. **Apply Least-Privilege IAM Bindings:** Grant `roles/iam.serviceAccountTokenCreator` to `backend-runtime@...` scoped strictly on `ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com`, and `roles/aiplatform.user` on the dedicated Gemini SA. Confirm zero user-managed static JSON keys exist.
3. **Apply Database Migrations:** Apply `098_central_ai_vertex_production_readiness.sql` and `112_central_ai_rls_and_application_hardening.sql` to staging, then production PostgreSQL 17.
4. **Run Live PostgreSQL 17 RLS & Concurrency Suite:**
   ```bash
   DATABASE_URL="postgresql://..." CONTROL_PLANE_SECRET="..." npx tsx --test server/ai/aiPostgresRlsAcceptance.test.ts
   ```
   Confirm `PG-RLS-1` and `PG-RLS-2` pass with `0` failures and `0` skips.
5. **Deploy Unified Backend (`europe-west1`):** Deploy using `deploy/cloud-run/unified-backend-service.yaml` as `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com` without `GEMINI_API_KEY` or `GOOGLE_APPLICATION_CREDENTIALS`.
6. **Run Live Vertex AI Production Auth & Inference Probe:**
   ```bash
   npx tsx scripts/verify-vertex-ai-production-auth.ts --live-inference
   ```
   Confirm exit code `0`, `overallPassed: true`, `apiKeyRejectedInProduction: true`, `identityChainVerified: true`, and `shortLivedTokenVerified: true`.
7. **Post-Cutover Legacy Cleanup:** After 7 days of clean logs confirming zero traffic on `vertex-express`, disable (do not delete) the legacy identity for 14 days before final removal.

---

## 7. Authoritative Documentation Index

1. `docs/ai/GEMINI_VERTEX_AI_PRODUCTION_ARCHITECTURE.md`
2. `docs/ai/AI_PLATFORM_ADMINISTRATION.md`
3. `docs/ai/SCHOOL_INSTANCE_AI_ACTIVATION.md`
4. `docs/ai/AI_ENTITLEMENT_AND_QUOTA_GOVERNANCE.md`
5. `docs/ai/AI_USAGE_AND_COST_ACCOUNTING.md`
6. `docs/ai/AI_SECURITY_AND_TENANT_ISOLATION.md`
7. `docs/ai/AI_PRODUCTION_ACCEPTANCE_TESTS.md`
8. `docs/infrastructure/GEMINI_VERTEX_AI_IAM_RECONCILIATION.md`
9. `docs/ai/GEMINI_VERTEX_AI_PRODUCTION_REMEDIATION_REPORT.md` (this report)
