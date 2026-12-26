# AI Production Acceptance Tests & Verification Matrix

This document defines the automated and live-environment acceptance suites required to validate production readiness of the Central Gemini / Vertex AI infrastructure. Every check clearly separates **Repository/Unit-Tested** from **Live Environment Verified** (`BLOCKED` until executed in GCP / PostgreSQL 17).

---

## 1. Automated Repository Test Suites (Executed & Passing)

| Suite | Command | Coverage | Current Status |
| :--- | :--- | :--- | :--- |
| Static Migration Validator | `npm run test:migrations:static` | Verifies migrations `001`–`098` ordering, SQL hygiene, and Supabase/PostgreSQL compatibility | **PASSED** (`count: 98, highestVersion: 98`) |
| Vertex AI Impersonation Tests | `npx tsx --test server/ai/impersonatedGeminiCredentials.test.ts` | Source SA enforcement, canonical target SA validation, promise caching, token refresh delegation, 403 fail-closed, no prod fallback to ADC/API key, single factory check, zero frontend exposure | **PASSED** (`10/10`) |
| Central AI Gateway Suite | `npx tsx --test server/ai/aiGateway.test.ts` | Fail-closed DB auth, revoked sessions, substituted instances, idempotency conflict (`409`), oversized response rejection, lesson/textbook/exam/CBT/QB/Provisioning Agent workflows, tenant isolation, timeout (`504`), retries, strict quota & null token handling | **PASSED** (`13/13`) |
| AI Advisor & Platform Admin Suite | `npx tsx --test server/ai/aiAdvisorAndAdmin.test.ts` | Advisor entitlement, token quota, minor parent consent, super-admin enforcement, zero browser key leakage | **PASSED** (`2/2`) |
| AI Production Readiness Remediation Suite | `npx tsx --test server/ai/aiProductionReadiness.test.ts` | IAM 503 retry + 403 fail-closed, concurrent refresh dedup, Vertex AI 401/403 revocation eviction, `verifyProductionAuthChain`, Gemini 4 sampling omission & deprecated model rejection, live emergency shutdown/model/capability toggles, authenticated `probeHealth`, idempotent `SchoolAiActivationService` lifecycle, prompt/SSRF hardening, commercial budget ceiling, concurrent burst quota reservation & failure rollback, UTC month boundary reset, estimated vs verified cost separation, multi-tenant noisy-neighbor isolation | **PASSED** (`12/12`) |

---

## 2. Separated Live PostgreSQL 17 RLS & Atomic Quota Acceptance Suite

- **File:** `server/ai/aiPostgresRlsAcceptance.test.ts`
- **Command (against staging/production PostgreSQL 17 after applying Migration `098`):**
  ```bash
  DATABASE_URL="postgresql://..." CONTROL_PLANE_SECRET="..." npx tsx --test server/ai/aiPostgresRlsAcceptance.test.ts
  ```
- **What it proves on live PostgreSQL 17:**
  1. `PG-RLS-1`: All 7 AI tenant tables have `relrowsecurity = true` AND `relforcerowsecurity = true`; cross-tenant `SELECT` returns 0 rows; cross-tenant `INSERT` fails RLS `WITH CHECK`; `UPDATE` on `control_plane.ai_platform_admin_audit_logs` is blocked by immutability trigger.
  2. `PG-RLS-2`: 6 parallel PostgreSQL connections calling `production.reserve_ai_quota(...)` against a 1,000-token cap with 500-token reservations allow **exact count = 2** and deny **exact count = 4** with `MONTHLY_TOKEN_QUOTA_EXCEEDED`.
- **Current Environment Status:** `BLOCKED` (`SKIP BLOCKED_NO_DATABASE_URL` in isolated build container — intentionally never faked).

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
- **Expected Passing Output:** Exit code `0`, `authMode: "vertex_ai_impersonated"`, `sourceServiceAccount: "backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com"`, `targetServiceAccount: "ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com"`, `tokenObtained: true`, `staticKeyUsed: false`, `fallbackAllowedInProduction: false`.
- **Observed Build-Container Execution:** Executed `npx tsx scripts/verify-vertex-ai-production-auth.ts` -> **correctly failed closed (`EXIT_CODE=1`)** with `failureCategory: "invalid_source_identity"` and `lastErrorCode: "SOURCE_IDENTITY_MISMATCH"` because the sandbox identity (`ais-sandbox@...`) is not `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`.
- **Live GCP Verification Status:** `BLOCKED` until IAM reconciliation and Cloud Run deployment are performed in `curious-subject-477114-e4`.
