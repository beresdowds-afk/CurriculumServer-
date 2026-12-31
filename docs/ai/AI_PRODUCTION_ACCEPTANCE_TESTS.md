# AI Production Acceptance Tests & Verification Matrix

This document defines the automated and live-environment acceptance suites required to validate production readiness of the Central Gemini / Vertex AI infrastructure. Every check strictly separates **Automated/Unit-Tested (`TESTED`)** from **Live Environment Verified (`LIVE-VERIFIED` vs. `BLOCKED`)**.

---

## 1. Automated Repository Test Suites (Executed & Passing)

| Suite | Command | Coverage | Current Status |
| :--- | :--- | :--- | :--- |
| Vertex AI Impersonation Tests | `npx tsx --test server/ai/impersonatedGeminiCredentials.test.ts` | Source SA enforcement, canonical target SA validation, promise caching, token refresh delegation, 403 fail-closed, no prod fallback to ADC/API key, single factory check, zero frontend exposure | **PASSED (`10/10`)** |
| Central AI Gateway Suite | `npx tsx --test server/ai/aiGateway.test.ts` | Fail-closed DB auth, revoked sessions, substituted instances, idempotency conflict (`409`), oversized response rejection, lesson/textbook/exam/CBT/QB/Provisioning Agent workflows, tenant isolation, timeout (`504`), retries, strict quota & null token handling | **PASSED (`13/13`)** |
| AI Advisor & Platform Admin Suite | `npx tsx --test server/ai/aiAdvisorAndAdmin.test.ts` | Advisor entitlement, token quota, minor parent consent, super-admin enforcement, zero browser key leakage | **PASSED (`2/2`)** |
| AI Production Readiness Remediation Suite | `npx tsx --test server/ai/aiProductionReadiness.test.ts` | `A1–A5` (IAM retry/fail-closed, refresh dedup, revocation eviction, observed `sourceServiceAccount`, Gemini 4 sampling omission + `gemini-4-neon`/`gemini-3.5-flash-lite`), `B1–B4` (live emergency shutdown, model/capability toggles, authenticated `probeHealth`, global daily/monthly limits, production fail-closed DB outage), `C1–C2` (idempotent school activation lifecycle, commercial cap clamping, subscription expiry/cancellation auto-suspend/revoke), `D1–D3` (prompt/role-tag/secret/base64/SSRF hardening, school budget ceiling), `E1–E3` (effective budget hierarchy, atomic quota concurrency & rollback, UTC month boundary reset, real `getUsageStats()` token/cost reporting, estimated vs verified cost separation), `F1` (multi-tenant noisy-neighbor isolation), `G1` (Migration `112` registration & SQL invariants) | **PASSED (`18/18`)** |
| **Combined AI Test Run** | `npx tsx --test server/ai/*.test.ts` | All 5 files (`43` runnable + `2` live-PG tests skipped without `DATABASE_URL`) | **PASSED (`43/43` runnable, `0` failed, `2` skipped `BLOCKED_NO_DATABASE_URL`)** |
| Migration `112` Static Validation | `npx tsx scripts/verify-migrations-static.ts` | Validates `112_central_ai_rls_and_application_hardening.sql` registry entry, SQL syntax, and verified RLS predicates | **MIGRATION 112 CLEAN (`0` findings)** *(Note: unrelated pre-existing `110_tenant_safe_domain_lifecycle_hardening.sql` still triggers 2 non-AI findings in the global script)* |

---

## 2. Separated Live PostgreSQL 17 RLS & Atomic Quota Acceptance Suite

- **File:** `server/ai/aiPostgresRlsAcceptance.test.ts`
- **Command (against staging/production PostgreSQL 17 after applying Migrations `098` & `112`):**
  ```bash
  DATABASE_URL="postgresql://..." CONTROL_PLANE_SECRET="..." npx tsx --test server/ai/aiPostgresRlsAcceptance.test.ts
  ```
- **What it proves on live PostgreSQL 17:**
  1. `PG-RLS-1`:
     - All 7 AI tenant tables (`production.tenant_ai_entitlements`, `school_ai_configurations`, `school_ai_activation_events`, `ai_quota_reservations`, `ai_gateway_requests`, `ai_gateway_usage_metrics`, `ai_gateway_audit_events`) AND both control-plane AI tables (`control_plane.ai_platform_provider_configs`, `control_plane.ai_platform_admin_audit_logs`) have `relrowsecurity = true` AND `relforcerowsecurity = true`.
     - Cross-tenant `SELECT` returns `0` rows; cross-tenant `INSERT` fails RLS `WITH CHECK`; tenant context receives `0` rows from `control_plane.ai_platform_*`.
     - Both `UPDATE` and `DELETE` on `control_plane.ai_platform_admin_audit_logs` (using authentic Migration `098` schema columns and `action = 'provider_health_probed'`) are blocked by `control_plane.reject_ai_admin_audit_mutation()`.
  2. `PG-RLS-2`:
     - 6 parallel PostgreSQL connections calling the exact 11-parameter `production.reserve_ai_quota(...)` against a `1,000`-token cap with `500`-token reservations allow **exact count = 2** and deny **exact count = 4** with `denial_reason = 'MONTHLY_TOKEN_BUDGET_EXCEEDED'`.
- **Current Environment Status:** `IMPLEMENTED` / `BLOCKED` (`SKIP BLOCKED_NO_DATABASE_URL` in isolated build container — intentionally never faked).

---

## 3. Separately Executable Production Vertex AI Authentication Acceptance Script

- **File:** `scripts/verify-vertex-ai-production-auth.ts`
- **Commands (run inside Cloud Run `unified-backend` container executing as `backend-runtime`):**
  ```bash
  # Step 1: Verify source identity + IAM impersonation + short-lived access token acquisition (no inference cost)
  npx tsx scripts/verify-vertex-ai-production-auth.ts

  # Step 2: Full end-to-end Vertex AI inference probe in europe-west1
  npx tsx scripts/verify-vertex-ai-production-auth.ts --live-inference
  ```
- **Built-in Negative & Positive Assertions:**
  - `apiKeyRejectedInProduction`: proves `GEMINI_API_KEY` is rejected when `NODE_ENV=production` and `AI_IMPERSONATED_SERVICE_ACCOUNT` is absent.
  - `identityChainVerified`: proves observed `sourceServiceAccount === 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com'` AND `targetServiceAccount === 'ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com'`.
  - `shortLivedTokenVerified`: proves obtained access token has valid finite TTL `0 < remainingTtlSeconds <= 3660`.
- **Observed Build-Container Execution:** Executed `npx tsx scripts/verify-vertex-ai-production-auth.ts` -> **correctly failed closed (`EXIT_CODE=1`)** with `apiKeyRejectedInProduction: true`, `failureCategory: "invalid_source_identity"`, `lastErrorCode: "SOURCE_IDENTITY_MISMATCH"`, and `sourceServiceAccount: null` because the sandbox identity (`ais-sandbox@...`) is not `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`.
- **Live GCP Verification Status:** `IMPLEMENTED` / `BLOCKED` until IAM reconciliation and Cloud Run deployment are performed in `curious-subject-477114-e4`.
