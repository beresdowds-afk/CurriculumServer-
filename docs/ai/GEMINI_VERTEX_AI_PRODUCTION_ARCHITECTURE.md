# Gemini / Vertex AI Production Architecture

**Repository:** `beresdowds-afk/CurriculumServer-`
**GCP Project:** `curious-subject-477114-e4` (Project Number: `797788066041`)
**Primary Region:** `europe-west1`
**Authoritative Entry Point:** Central AI Gateway (`server/ai/`)

---

## 1. Non-Negotiable Architecture Topology

All AI workloads across Curriculum Server, Curriculum Flow, Independent Teachers Suite, provisioned school instances, and the read-only Provisioning Agent execute through a single centralized AI Gateway owned exclusively by the central platform:

```text
SCHOOL APPLICATIONS / CURRICULUM SERVER / CURRICULUM FLOW / TEACHERS SUITE
  |
  v
CENTRAL AI GATEWAY (/api/ai/v1/*)
  |
  v
AUTHENTICATION (Signed Bearer Token + PostgreSQL Session/Membership Verification)
  |
  v
TENANT & INSTANCE ISOLATION (VerifiedTenantPrincipal + Forced RLS)
  |
  v
PERMISSION, COMMERCIAL SUBSCRIPTION & ENTITLEMENT CHECKS
  |
  v
ATOMIC QUOTA RESERVATION & EFFECTIVE BUDGET ENFORCEMENT (UTC Billing Period)
  |
  v
MODEL ROUTING & LIVE PLATFORM GOVERNANCE (Model Capability Registry + Fallback)
  |
  v
UNIFIED BACKEND (Cloud Run: backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com)
  |
  v
GOOGLE SERVICE ACCOUNT IMPERSONATION (IAM Credentials API: short-lived access token)
  |
  v
DEDICATED GEMINI SERVICE ACCOUNT (ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com)
  |
  v
VERTEX AI / GEMINI (europe-west1, @google/genai SDK)
  |
  v
SCHEMA RESPONSE VALIDATION & SECURITY ENRICHMENT
  |
  v
ATOMIC QUOTA SETTLEMENT, USAGE METERING & IMMUTABLE AUDIT LOGGING
  |
  v
REQUESTING APPLICATION
```

---

## 2. Hard Security & Ownership Boundaries

1. **Zero School-Level GCP/AI Credentials:** Provisioned school instances NEVER receive platform Gemini API keys, static service-account JSON keys, direct access to the Gemini service account, or direct Vertex AI IAM permissions.
2. **Production Authentication Fail-Closed Policy:**
   - When `NODE_ENV=production` or `K_SERVICE` is set, `resolveGeminiAuthMode()` mandates `vertex_ai_impersonated` with a valid `AI_IMPERSONATED_SERVICE_ACCOUNT`.
   - Production NEVER falls back to `GEMINI_API_KEY` or direct runtime ADC. Missing or malformed target identity returns `unconfigured` and fails closed (`503`).
   - Source runtime identity MUST match `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`; any identity mismatch fails closed with `SOURCE_IDENTITY_MISMATCH`.
   - `verifyProductionAuthChain()` resolves the live impersonation credential bundle and reports the real observed `sourceServiceAccount` (never echoing the expected value).
   - `/api/admin/adc-diagnostic` accurately reports `VERTEX_AI_IMPERSONATED`, `impersonatedServiceAccount`, and `productionMode` without reporting false `UNCONFIGURED` or legacy API-key warnings.
3. **Short-Lived Impersonated Credential Lifecycle (`server/ai/impersonatedGeminiCredentials.ts`):**
   - Uses `google-auth-library` `Impersonated` client scoped strictly to `https://www.googleapis.com/auth/cloud-platform` with `lifetime: 3600` seconds.
   - Bounded exponential-backoff retry on transient IAM errors (`429`/`500`/`502`/`503`/`504`/network timeouts); zero retries on permanent IAM `403`/`PERMISSION_DENIED`.
   - Deduplicates concurrent token refresh promises across parallel callers.
   - Evicts cached impersonated credentials immediately upon Vertex AI `401`/`403` revocation responses (`handleProviderAuthFailure`).
4. **Shared Single Factory:** All backend Gemini modules (`server/ai/geminiProvider.ts`, `server/assessments/geminiAssessmentClient.ts`, `server/textbooks/textbookIllustrationService.ts`) obtain their `GoogleGenAI` client exclusively through `defaultGeminiCredentialProvider`.

---

## 3. Authoritative Model Capability Registry (`server/ai/modelConfig.ts`)

| Model ID | Tier | Sampling Params (`temperature`/`topP`/`topK`) | Region Support | Status |
| :--- | :--- | :--- | :--- | :--- |
| `gemini-4-hydrogen` | `standard` / `reasoning` | **Omitted** (required for Gemini 4 / Helium) | `europe-west1`, `global` | `available` |
| `gemini-4-neon` | `standard` | **Omitted** (required for Gemini 4 / Helium) | `europe-west1`, `global` | `available` |
| `gemini-3.5-flash-lite` | `fast` | Supported | `europe-west1`, `global` | `available` |
| `gemini-3.1-flash-lite` | `fast` | Supported | `europe-west1`, `global` | `available` |
| `gemini-4-argon` | `standard` | **Omitted** | `europe-west1`, `global` | `available` |
| `gemini-4-carbon` | `reasoning` | **Omitted** | `europe-west1`, `global` | `available` |

- Deprecated models (`gemini-1.5-*`, `gemini-2.0-*`, `gemini-2.5-*`, `gemini-pro`, `gemini-ultra`) and unregistered model identifiers are rejected fail-closed by `validateRegisteredGeminiModel()`.
- Callers cannot override model selection from the browser (`modelOverride` is rejected with `400 VALIDATION_ERROR`).

---

## 4. Cloud Run Deployment Baseline (`deploy/cloud-run/unified-backend-service.yaml`)

- **Service Account:** `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`
- **Ingress:** `internal` (frontends proxy through controlled boundary)
- **Required Env Vars:**
  - `GOOGLE_GENAI_USE_VERTEXAI=true`
  - `GOOGLE_CLOUD_PROJECT=curious-subject-477114-e4`
  - `GOOGLE_CLOUD_LOCATION=europe-west1`
  - `AI_IMPERSONATED_SERVICE_ACCOUNT=ais-gemini-key-896645ef4fc7445@797788066041.iam.gserviceaccount.com`
- **Prohibited Env Vars / Mounts:** `GEMINI_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, static service-account JSON secrets.

---

## 5. Verification Status Boundary

- **Code & AI Migration Verification:** `IMPLEMENTED` and `TESTED` (`43/43` runnable automated AI tests passing across `server/ai/*.test.ts`; forward-only Migration `112` registered in `CANONICAL_MIGRATION_REGISTRY` with zero static validation findings).
- **Live Cloud Run Deployment, Live PostgreSQL 17 RLS & Live Vertex AI Impersonation:** `BLOCKED` pending live GCP IAM reconciliation (`docs/infrastructure/GEMINI_VERTEX_AI_IAM_RECONCILIATION.md`), Migrations `098` & `112` deployment on staging/production PostgreSQL 17, Cloud Run deployment, and execution of `scripts/verify-vertex-ai-production-auth.ts --live-inference` inside the production `backend-runtime` container.
