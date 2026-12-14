# WP4 Application Integration Report

- **Repository**: `beresdowds-afk/CurriculumServer-`
- **Branch**: `chore/wp4-post-wp3-readiness` (base `d0f9fab2795029c2a9b0a81da19b7b9835209655`)
- **Applications Audited**:
  1. **Curriculum Server** (`apps/curriculum-server/server.ts`, `vite.server.config.ts`, `deploy/cloud-run/curriculum-server-service.yaml`)
  2. **Curriculum Flow** (`apps/curriculum-flow/server.ts`, `vite.flow.config.ts`, `deploy/cloud-run/curriculum-flow-service.yaml`)
  3. **Unified Backend** (`server.ts`, `deploy/cloud-run/unified-backend-service.yaml`, `server/billingPaymentsServer.ts`, `server/billingPaymentsProxy.ts`, `server/verification/*`)

---

## Part A — Service URLs, Reverse Proxy & CORS Configuration

| Boundary | Verified Contract & Evidence | Status |
|---|---|---|
| **Curriculum Server -> Unified Backend** | `deploy/cloud-run/curriculum-server-service.yaml` sets `UNIFIED_BACKEND_URL=https://unified-backend-797788066041.europe-west1.run.app`, `APP_IDENTITY=curriculum_server`, `NODE_ENV=production`. `apps/curriculum-server/server.ts` routes `/api/*` through `createFrontendBackendProxyHandler` (`server/security/frontendBackendProxy.ts`). | **PASS (Static/Unit)**; Live HTTPS custom-domain probe **NOT_VERIFIED** |
| **Curriculum Flow -> Unified Backend** | `deploy/cloud-run/curriculum-flow-service.yaml` sets `UNIFIED_BACKEND_URL=https://unified-backend-797788066041.europe-west1.run.app`, `APP_IDENTITY=curriculum_flow`, `NODE_ENV=production`. `apps/curriculum-flow/server.ts` routes `/api/*` through the same shared SSRF-safe reverse proxy. | **PASS (Static/Unit)**; Live HTTPS custom-domain probe **NOT_VERIFIED** |
| **SSRF & Upstream URL Guard** | `validateUnifiedBackendUrl()` blocks cloud metadata IPs/hosts (`169.254.169.254`, `metadata.google.internal`, `metadata.goog`, `0.0.0.0`), rejects embedded credentials, requires `https://` in `NODE_ENV=production`, and fails closed with `503 BACKEND_UPSTREAM_UNCONFIGURED` when absent (verified in `server/wp4IntegrationAndPersistence.test.ts`). | **PASS** |
| **Frontend Client Base URL** | `src/services/unifiedApiClient.ts` resolves `import.meta.env.VITE_API_URL || window.location.origin` in browser contexts (same-origin `/api/*` proxied by frontend Express runtime; zero hardcoded `localhost` in browser bundles). | **PASS** |
| **Strict CORS Allowlist** | `server/security/corsPolicy.ts` allows only canonical production origins (`curriculumserver.com.ng`, `www.curriculumserver.com.ng`, `curriculumflow.com.ng`, `www.curriculumflow.com.ng`), verified `*.curriculumflow.com.ng` tenant subdomains, and strictly validated `https://` entries in `CORS_ALLOWED_ORIGINS`. Sets `Vary: Origin`, rejects `*`, `null`, `http://localhost`, and arbitrary origins in production with `403 CORS_ORIGIN_FORBIDDEN`. | **PASS** |
| **Non-Blocking Finding — Dev Fallback Metadata** | `server.ts:1057–1075` (`/api/domains/diagnose`) retains hardcoded AI Studio preview URLs as diagnostic fallback metadata. Does not affect auth, CORS, or proxy routing, but should be cleaned up in WP5. | **LOW RISK (Deferred to WP5)** |

---

## Part B — Authentication, Tenant Context & OIDC / Service-to-Service Identity

- **Header Propagation**: `frontendBackendProxy.ts` forwards `Authorization`, `Cookie`, `Idempotency-Key`, `X-Correlation-ID`, `X-Tenant-ID`, `X-Application-Instance-ID`, `X-Application-ID`, and edge-sync headers while stripping hop-by-hop headers.
- **Zero Client Privilege Escalation**: `server.ts` enforces CS-TAME forged-header/tenant gateway (`createAuthoritativeCsTameGatewayMiddleware`), cryptographically verified HMAC-SHA256 / platform admin sessions, and PostgreSQL `FORCE ROW LEVEL SECURITY` (`control_plane` / `production` schemas).
- **Service-to-Service OIDC**: `server/billingPaymentsProxy.ts` acquires GCP metadata OIDC identity tokens (`http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=<origin>&format=full`) and sends them via `X-Serverless-Authorization`, keeping end-user `Authorization` intact.
- **No Browser Secrets**: Zero private API keys, database URLs, or signing secrets are embedded in `dist/server-app` or `dist/flow-app` Vite bundles.
- **Live Verification Gap**: Live Google OIDC sign-in flow, live Cloud Run metadata OIDC token exchange, and live PostgreSQL `FORCE RLS` execution are **NOT_VERIFIED** in this offline workspace.

---

## Part C — Health, Liveness & Readiness Endpoints

| Service | Liveness Endpoints | Readiness Endpoints | Secret Disclosure | Verification |
|---|---|---|---|---|
| **Unified Backend** (`server.ts`) | `GET /healthz`, `GET /livez`, `GET /api/health` -> HTTP `200` (`status: 'alive'`, zero DB dependency) | `GET /readyz`, `GET /api/v1/readyz` -> verifies PostgreSQL pool, migrations, SCME hydration, and CORS allowlist validity -> HTTP `200` or `503` (`not_ready`); `GET /api/v1/health/dependencies` exposes safe dependency summaries | **None** (no secrets, tokens, or connection strings emitted) | **PASS** (compiled bundle boot verified in `releasePipelineGovernance.test.ts` + P3-13 PASS) |
| **Curriculum Server** (`apps/curriculum-server/server.ts`) | `GET /healthz`, `GET /livez` -> HTTP `200` | `GET /readyz` -> verifies built bundle + valid `UNIFIED_BACKEND_URL` in production -> HTTP `503` if missing | **None** | **PASS** (`independentDeployment.test.ts` + P3-13 PASS) |
| **Curriculum Flow** (`apps/curriculum-flow/server.ts`) | `GET /healthz`, `GET /livez` -> HTTP `200` | `GET /readyz` -> verifies built bundle + valid `UNIFIED_BACKEND_URL` in production -> HTTP `503` if missing | **None** | **PASS** (`independentDeployment.test.ts` + P3-13 PASS) |

---

## Part D — Billing & Payments Integration

- **Fail-Closed Proxy (`server/billingPaymentsProxy.ts`)**: Missing, invalid, embedded-credential, or non-HTTPS `BILLING_PAYMENTS_SERVICE_URL` fails closed with HTTP `503 BILLING_PAYMENTS_UNAVAILABLE` (verified in `server/wp4IntegrationAndPersistence.test.ts` and `server/billingPaymentsProxy.test.ts`).
- **Webhook Raw Body & Signature Preservation**: `server.ts` preserves raw `Buffer` bodies for payment webhooks (`paystack`, `flutterwave`, `opay`, `interswitch`, `bank_transfer`) and `billingPaymentsProxy.ts` forwards provider signature headers (`x-paystack-signature`, `verif-hash`, `sha512`, `x-interswitch-signature`, `x-bank-transfer-signature`).
- **Idempotency & Concurrency**: Verified via WP3 hardened `server/billing/paymentIdempotency.test.ts` (3/3 PASS with deterministic concurrent duplicate barrier confirming single provider charge, 409 in-flight handling, and 200 replay once checkout URL is persisted).
- **Live Payments Policy**: `BILLING_PAYMENTS_LIVE_ENABLED=false` fail-closed default remains intact. Live PSP sandbox/production settlement is **NOT_VERIFIED**.

---

## Part E — Prembly Institutional Verification & Deferred Individual KYC

- **Fail-Closed Default**: `deploy/cloud-run/unified-backend-service.yaml` explicitly configures `PREMBLY_LIVE_VERIFIED="false"`, `PREMBLY_API_BASE_URL="https://api.prembly.com"`, `PREMBLY_API_TIMEOUT_MS="15000"`, `PREMBLY_WEBHOOK_REPLAY_WINDOW_SECONDS="300"`.
- **CS-SCME Exclusive Credential Retrieval**: `server/verification/premblyScmeCredentials.ts` retrieves API keys and webhook signing secrets exclusively via CS-SCME (`unified-backend` / `backend-runtime` workload lease), never from frontend services or hardcoded values. Returns `configured: false` / `credentialSource: 'unconfigured'` when SCME is absent and redacts API keys/signatures (`redactPremblySecrets`).
- **Policy Invariant**: Institutional legal verification and educational authorization are mandatory server-side (client-supplied verification status fields are rejected with `403 CLIENT_VERIFICATION_STATUS_FORBIDDEN`), while individual representative KYC remains deferred until sensitive administrative operations or policy thresholds require it.
- **Signed Webhooks**: `POST /webhooks/prembly/verification` verifies raw-body HMAC-SHA256 signature (`x-prembly-signature` / `x-signature`) with replay-window and idempotency protection.
- **Live Verification Gap**: Live Prembly API calls and live CS-SCME Secret Manager leases are **NOT_VERIFIED** (intentionally disabled via `PREMBLY_LIVE_VERIFIED=false`).

---

## Part F — Independent Application Boundaries

- **Build-Time Identity Lock**: `vite.server.config.ts` locks `__CURRICULUM_APP_IDENTITY__ = 'curriculum_server'`; `vite.flow.config.ts` locks `__CURRICULUM_APP_IDENTITY__ = 'curriculum_flow'`. Legacy combined frontend shells are retired (`independentDeployment.test.ts`: PASS).
- **Bidirectional Cross-App Navigation**: Public links between Curriculum Server (`https://curriculumserver.com.ng/`) and Curriculum Flow (`https://curriculumflow.com.ng/`) plus shared school-instance handoffs (`?app=instance&instance=<id>&from=<origin>`) enforce strict origin allowlists with zero open redirects (`test:separation`: `22/22` PASS).
- **Zero Cross-App Backend Coupling**: Standalone frontend Dockerfiles (`apps/curriculum-server/Dockerfile`, `apps/curriculum-flow/Dockerfile`) isolate frontend runtime bundles and copy only `server/security/frontendBackendProxy.ts`; `unified-backend` boots in `UNIFIED_BACKEND_API_ONLY=true` mode without Vite.

---

## Live Infrastructure Dependencies Classified `NOT_VERIFIED`

| Dependency | Reason `NOT_VERIFIED` in WP4 | Required Live Verification Action |
|---|---|---|
| Live custom domains (`curriculumserver.com.ng`, `curriculumflow.com.ng`) | No live Cloud Run deployments executed or probed from offline workspace | Probe `/healthz`, `/readyz`, `/api/v1/health`, and CORS headers post-deployment |
| Live PostgreSQL (Supabase default / Cloud SQL standalone) | No `DATABASE_URL` / `TEST_DATABASE_URL` in offline workspace | Run `npm run db:migrate:status` and `npm run test:postgres:acceptance` against target DB |
| Live GCP Metadata OIDC & Cloud KMS / CS-SCME Secret Manager | No live GCP credentials or metadata server in container | Verify on deployed `unified-backend` Cloud Run revision under `backend-runtime` SA |
| Live Billing Payments Service (`BILLING_PAYMENTS_SERVICE_URL`) & PSPs | Live payments disabled (`BILLING_PAYMENTS_LIVE_ENABLED=false`) | Execute controlled sandbox test when separately approved |
| Live Prembly API & Signed Webhooks | Intentionally disabled (`PREMBLY_LIVE_VERIFIED=false`) | Register CS-SCME credentials and execute sandbox verification when separately approved |
