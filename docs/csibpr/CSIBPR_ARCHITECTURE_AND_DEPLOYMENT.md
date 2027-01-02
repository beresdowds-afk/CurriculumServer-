# Curriculum Server School Instance Billing & Payments Runtime (CSIBPR)

## 1. Architectural Role & Ownership Boundaries

**CSIBPR** is the dedicated, independently deployable **Cloud Run Service** deployed per Curriculum Server school instance (`ONE SCHOOL INSTANCE = ONE DEDICATED CLOUD RUN SERVICE`, running under a dedicated per-school runtime service account).

It executes a single school's authorized billing, payment collection, independent payment verification, refunds, provider reconciliation, and F20 accounting outbox synchronization while strictly preserving existing platform boundaries:

| Concern | Authoritative Owner | CSIBPR Relationship |
|---|---|---|
| School Billing, Collections, Webhooks, Refunds, Reconciliation | **CSIBPR (`apps/school-instance-billing-payments-runtime/` + `server/csibpr/`)** | Authoritative runtime execution per school instance |
| School Double-Entry General Ledger | **F20 School Finance (`school_finance.*`, `server/schoolFinance/`)** | Consumed via `F20AccountingPort` + durable `csibpr_f20_outbox_events`; **zero duplicate general ledger** |
| Staff Payroll & Salaries (F21.2–F21.8) | **Staff Payroll (`server/payroll/`, Migration 117)** | Coexists cleanly under F21; Administrative Suite unifies Billing & Collections (CSIBPR) + Payroll tabs |
| Staff Directory (F3) | **HR Management (`production.staff`)** | Authoritative staff identity; **zero competing staff registry** |
| School PSP Provisioning & Secret Storage | **Curriculum Payment Provider Provisioner / SCME / Google Secret Manager** | Read-only discovery from `school_finance.payment_runtime_provisioning` + server-side Secret Manager leasing; **provisioner code & IAM untouched** |
| Platform SaaS Subscriptions & Control Plane Billing | **Platform Billing (`billing.*`, `apps/billing-payments/`)** | **Strictly isolated — never imported, queried, or mutated by CSIBPR** |

---

## 2. Database Schema & Standalone Compatibility (Migration 118)

- **Forward migration:** `src/db/migrations/118_csibpr_school_billing_payments_runtime.sql`
- **Rollback migration:** `src/db/migrations/rollback/118_csibpr_school_billing_payments_runtime.down.sql`
- **Canonical registry:** Registered as version `118` in `packages/shared-types/src/canonicalMigrationRegistry.ts` (`standaloneSchoolSafe: true`, `databaseTarget: 'both_control_plane_and_school_db'`).

Tables created under `school_finance.*` (all integer minor units, `ENABLE` + `FORCE ROW LEVEL SECURITY`, `REVOKE ALL FROM PUBLIC`, `production.is_verified_tenant_context(tenant_id)` policies, tenant-column immutability triggers):
1. `school_finance.csibpr_invoices`
2. `school_finance.csibpr_invoice_line_items`
3. `school_finance.csibpr_transactions`
4. `school_finance.csibpr_webhook_events` (append-only trigger enforced)
5. `school_finance.csibpr_reconciliation_entries`
6. `school_finance.csibpr_f20_outbox_events`
7. `school_finance.csibpr_audit_events` (append-only trigger enforced)

Zero raw provider API keys or webhook secrets are ever stored in PostgreSQL.

---

## 3. Payment Provider Adapters & Honest Capability Matrix

Implemented in `server/csibpr/csibprProviderAdapters.ts` behind an extensible `CsibprProviderAdapterRegistry` with strict HTTPS host allowlisting (`CSIBPR_ALLOWED_PROVIDER_HOSTS`):

| Provider | Hosted Checkout | Independent Verify | Signed Webhooks | Refunds | Single Disbursement | Notes |
|---|---|---|---|---|---|---|
| **Paystack** | Implemented (`POST /transaction/initialize`) | Implemented (`GET /transaction/verify/:ref`) | Implemented (raw-body HMAC-SHA512 `x-paystack-signature`) | Implemented (`POST /refund`) | Supported via verified school PSP | Requires active school Paystack merchant credentials in Secret Manager |
| **Flutterwave** | Implemented (`POST /v3/payments`) | Implemented (`GET /v3/transactions/verify_by_reference`) | Implemented (`verif-hash` timing-safe compare) | Implemented (`POST /v3/transactions/:id/refund`) | Supported via verified school PSP | Requires active school Flutterwave credentials & webhook hash in Secret Manager |
| **Stripe** | Implemented (`POST /v1/checkout/sessions`) | Implemented (`GET /v1/checkout/sessions`) | Implemented (raw-body HMAC-SHA256 `stripe-signature` + 5-min replay window) | Implemented (`POST /v1/refunds`) | **Explicitly Unsupported (`false`)** | Rejects disbursement requests with `422 PROVIDER_CAPABILITY_UNSUPPORTED` |
| **OPay / Interswitch / Bank Transfer** | **Explicitly Unsupported (`false`)** | **Explicitly Unsupported (`false`)** | **Explicitly Unsupported (`false`)** | **Explicitly Unsupported (`false`)** | **Explicitly Unsupported (`false`)** | Registered honestly via `LimitedCapabilityCsibprAdapter`; never claims unimplemented API calls work |

---

## 4. API Endpoints & Contracts

Mounted on both the standalone CSIBPR Cloud Run service (`apps/school-instance-billing-payments-runtime/server.ts`) and via the authenticated unified backend proxy (`server/csibpr/csibprBackendProxy.ts` in `server.ts`):

- **Health & Readiness (Standalone Service):**
  - `GET /healthz` — Process liveness probe
  - `GET /readyz` — Database connectivity, school identity binding, and authorized provider discovery check
- **Authenticated School Billing & Payments API (`/api/v1/school-billing-runtime/*`):**
  - `GET /readiness`
  - `GET /providers`
  - `GET /invoices`
  - `POST /invoices`
  - `POST /invoices/:invoiceId/void`
  - `GET /transactions`
  - `POST /payments/collect` (idempotent via `Idempotency-Key`, primary + retryable fallback routing; always returns `initialized`)
  - `POST /payments/:reference/verify` (independent provider verification + mismatch guard + invoice settlement + F20 posting)
  - `POST /payments/:transactionId/refund`
  - `POST /reconciliation/run`
  - `GET /reconciliation/entries`
  - `GET /f20/outbox`
  - `POST /f20/outbox/retry`
  - `GET /reports/summary`
  - `GET /audit`
- **School-Specific Signed Provider Webhooks (Raw Body Verified):**
  - `POST /api/v1/school-billing-runtime/webhooks/:provider` (`paystack`, `flutterwave`, `stripe`)

---

## 5. Build, Container Image & Per-School Deployment Requirements

### Local Build & Test
```bash
npm run build:csibpr
npm run test:csibpr
```

### Container Image Build (One Reusable Versioned Image Across Schools)
```bash
docker build -f apps/school-instance-billing-payments-runtime/Dockerfile -t csibpr:local .
```
- Multi-stage Alpine image building **only** `dist/csibpr/server.cjs` (non-root `node` user, port `8080`).
- Publish immutable digest (`@sha256:...`) to Artifact Registry via Google Cloud Build (`curriculum-ci-builder`).

### Per-School Cloud Run Service Deployment Template
Use `deploy/cloud-run/csibpr-service.template.yaml`, substituting per school:
- `SCHOOL_SLUG`, `SCHOOL_TENANT_ID`, `SCHOOL_ID`, `SCHOOL_INSTANCE_ID`
- Dedicated per-school runtime service account (`csibpr-<school-slug>@<project>.iam.gserviceaccount.com`) — **never** `backend-runtime`, `payment-prov-job-runtime`, or `billing-payments-runtime`
- `DATABASE_URL` injected from that school's Secret Manager secret
- `CSIBPR_PROVIDER_SECRET_REFS_JSON` mapping authorized provider codes to that school's Secret Manager version paths (`projects/<project>/secrets/school-<tenantId>-<provider>/versions/<ver>`)
- `CSIBPR_SERVICE_AUDIENCE` & `CSIBPR_ALLOWED_SERVICE_CALLERS` (allowlisting `unified-backend` OIDC identity)
- **Never** inject `PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY` or raw PSP secret keys as plain environment variables (the service refuses to start if `PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY` is present).
