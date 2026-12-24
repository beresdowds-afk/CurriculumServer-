# End-to-End Commercial Billing, Payment Settlement, and Provisioning Entitlement Architecture

## 1. Authoritative Single Journey

Curriculum Server enforces a single authoritative end-to-end journey uniting existing platform engines without creating parallel billing, entitlement, or provisioning systems:

```text
1. School Registration (Central Customer IAM — CustomerAuthAndOnboardingService)
2. Institutional Onboarding & Requirements Assessment (Durable Onboarding Application)
3. IIAPE & CFIPRE Infrastructure Assessment (DurableIiapeService / CfipreAiIntelligenceService)
4. Authoritative Commercial Quotation (CommercialPlatformEngine published Price Book -> CommercialEntitlementService)
5. Customer Agreement Acceptance (Immutable accepted snapshot hash)
6. Authoritative Unpaid Invoice & Payment Obligation Issuance (BillingRemediationEngine)
7. Hosted Payment Initialization (Paystack / Flutterwave via BillingRemediationEngine, idempotent)
8. Independent Server-Side Payment Settlement Verification & HMAC Webhook Reconciliation
9. Commercial Entitlement Activation, Official Receipt & Recurring Subscription Establishment
10. Internal Governance / Platform Admin / PIAM Approval (mandatory for dedicated infrastructure & institutional verification)
11. Provisioning Orchestrator Execution-Boundary Enforcement (FeatureProvisioningOrchestrator + CommercialAuthorizationVerifier)
12. Infrastructure Provisioning (CS-IIME / Schema / Migrations / Reusable Features)
13. Post-Provisioning Readiness Verification
14. School Instance Activation
15. Active Recurring Billing Subscription (grace-period protected; never auto-terminates active school on temporary renewal delay)
```

## 2. Engine Consolidation Map

| Responsibility | Authoritative Existing Engine | Key Integration |
| :--- | :--- | :--- |
| Customer identity & onboarding applications | `CustomerAuthAndOnboardingService` (`server/onboarding/customerAuthAndOnboardingService.ts`) | Isolated Central Customer JWT scope (`customer_id`) |
| Architecture profile & capacity evaluation | `DurableIiapeService` (`server/onboarding/durableIiapeService.ts`) | Versioned shared Supabase vs dedicated Cloud SQL profiles |
| Conversational requirements & OPEX advisory | `CfipreAiIntelligenceService` (`server/cfipre/ail/cfipreAilService.ts`) | 8-stage commercial lifecycle separation; OPEX approval never equals payment settlement |
| Authoritative catalog, pricing, VAT, promo validation | `CommercialPlatformEngine` (`server/commercial/commercialPlatformEngine.ts`) | Published Price Book versions only; rejects draft/superseded/tampered prices |
| Invoices, payment obligations, hosted checkout, settlement verification, webhooks, refunds, recurring subscriptions | `BillingRemediationEngine` (`server/billing/billingRemediationEngine.ts`) | Linked by `entitlementId`, `onboardingApplicationId`, `customerId`, `commercialSnapshotHash`, `priceBookVersionCode` |
| Commercial entitlement lifecycle & provisioning binding | `CommercialEntitlementService` (`server/onboarding/commercialEntitlementService.ts`) | Snapshot hash computation, immutable agreements, zero-payment governance, single-use `bound_provisioning_run_id` row lock |
| Coordinated & operation-level provisioning execution boundary | `FeatureProvisioningOrchestrator` (`server/features/provisioningOrchestrator.ts`) & `CommercialAuthorizationVerifier` (`server/provisioning/commercialAuthorizationVerifier.ts`) | Re-validates entitlement & snapshot hash before any infrastructure allocation; fails closed on outage, expiry, mismatch, or concurrent consumption |

## 3. API Endpoints and Authorization Rules

All endpoints are mounted under `/api/v1` and registered in `server/capabilities/productionCapabilityRegistry.ts`.

### Customer Endpoints (`requireCentralCustomer` — Central Customer Session, strict `customer_id` ownership)
- `POST /api/v1/customer/commercial/proposals` — Resolves authoritative pricing strictly from the published Price Book in `CommercialPlatformEngine`, rejects unpublished/superseded Price Books, currency mismatches, unauthorized discounts, and client price tampering; computes SHA-256 `commercialSnapshotHash`.
- `POST /api/v1/customer/commercial/entitlements/:entitlementId/accept` — Validates expiry, Price Book currency/publication status, and optional `expectedSnapshotHash`; transitions agreement to immutable `accepted` state and issues an idempotent open unpaid invoice and payment obligation in `BillingRemediationEngine`.
- `GET /api/v1/customer/commercial/entitlements/:entitlementId` & `GET /api/v1/customer/commercial/entitlements/:entitlementId/payment-status` — Returns separated Agreement, Invoice, Payment/Settlement, Entitlement, Receipt, and Recurring Subscription states for the owning customer.
- `POST /api/v1/customer/commercial/entitlements/:entitlementId/payments/initialize` — Derives amount/currency strictly from the persisted entitlement/invoice; rejects untrusted client payment flags (`paid`, `paymentConfirmed`, `bypassPayment`) and amount overrides; initializes idempotent hosted checkout and leaves `settlement_status = 'pending'`.
- `POST /api/v1/customer/commercial/entitlements/:entitlementId/payments/verify` — Performs independent server-side provider verification; rejects client flags, reference replay across entitlements, amount/currency/customer/application mismatches; keeps `pending` on provider outage (`PROVIDER_UNAVAILABLE`, HTTP `503`); activates entitlement, issues receipt, and activates recurring subscription only on verified settlement.

### Provider Webhook Endpoint (Constant-Time HMAC Signature Verified over `req.rawBody`)
- `POST /api/v1/customer/commercial/webhooks/:provider` (`paystack` | `flutterwave`) — Verifies cryptographic webhook signature (`401` on invalid/missing signature), handles duplicate webhook deliveries idempotently, reconciles settlement independently, and activates the bound entitlement without creating duplicate receipts or subscriptions.

### Platform Administrator Governance Endpoints (`platformAdministrator` — Central IAM `super_admin`)
- `POST /api/v1/platform/commercial/entitlements/:entitlementId/authorize-zero-payment` — Grants policy-authorized zero-payment entitlement with mandatory `super_admin` authority, explicit reason (`>= 5` chars), future `expiresAt`, and snapshot hash binding.
- `POST /api/v1/platform/commercial/entitlements/:entitlementId/governance` — Executes audited `suspend`, `revoke`, or `reinstate` transitions on an entitlement.
- `POST /api/v1/platform/commercial/entitlements/:entitlementId/refund` — Executes Platform-Admin-only refund via `BillingRemediationEngine` and revokes unconsumed entitlement on full refund.

### Customer UI Integration (`src/components/SchoolRegistrationWizard.tsx` + `src/services/commercialBillingClient.ts`)
- Step 5 supports authoritative commercial proposal generation (`POST /api/v1/customer/commercial/proposals`) when an approved IIAPE profile exists without an entitlement yet, strictly omitting client-computed pricing.
- Agreement acceptance, invoice issuance, hosted checkout initialization, and independent server verification are rendered as separate lifecycle stages alongside snapshot hash, verified receipt number, and active recurring subscription status.
- Checkout redirect query parameters (`reference`, `trxref`, `entitlement_id`, `provider`) are used strictly as unverified lookup references — browser redirect `status=success` or `paid=true` parameters are never trusted as proof of settlement.

### Direct School Provisioning Endpoint (`POST /api/v1/schools/provision`)
- Enforces `verifyCommercialAuthorization` wired to `CommercialPlatformEngine` (published Price Book), `BillingRemediationEngine` (`verifyBackendPayment` validating settled status, amount, currency, and receipt), and `CommercialEntitlementService.assertProvisioningEntitlementValid(...)` whenever a Price Book plan, payment reference, deferred authorization, entitlement ID, or `STRICT_COMMERCIAL_AUTHORIZATION=true` is active.

## 4. State Machines, Recurring Subscription Lifecycle & CFIPRE 8-Stage Separation

### Commercial Entitlement & Invoice Lifecycle
- `agreement_status`: `proposed` -> `accepted` (immutable) | `superseded` (only prior unaccepted proposals)
- `invoice.status`: `open` (unpaid) -> `partially_paid` | `paid` | `overdue` | `void` (initial onboarding invoice separates one-time setup line items from recurring subscription line items, discounts, and VAT)
- `settlement_status`: `unpaid` -> `pending` -> `verified` | `failed` | `expired` | `refunded` (or `zero_payment_authorized`)
- `entitlement_status`: `inactive` -> `active` -> `suspended` | `revoked` | `expired`

### Recurring Subscription Lifecycle (Phase 7 — `BillingRemediationEngine`)
- Activated automatically upon independent payment settlement verification (when `recurringAmountMinor > 0`), recording `commencementDate`, `interval`, `currentPeriodStart`, `currentPeriodEnd`, `nextBillingDate`, `gracePeriodDays`, and linkage to `entitlementId` & `onboardingApplicationId`.
- Scheduled recurring billing (`runRecurringBillingCycle`) generates renewal invoices idempotently per billing period key without duplicating invoices on re-runs.
- Payment failures (`recordSubscriptionPaymentFailure`) enter `grace_period` with scheduled retries and **never immediately suspend or terminate an active school** on temporary payment delay.
- Suspension applies cleanly only after `graceExpiresAt` expires; verified settlement of the overdue renewal invoice reactivates the subscription to `active` (`reactivatedAt` recorded); explicit cancellation transitions to `cancelled` with `autoRenew = false`.

### CFIPRE-AIL 8-Stage Lifecycle Separation (`CfipreAilCommercialLifecycleStages`)
CFIPRE-AIL explicitly tracks and separates all 8 stages:
1. `infrastructureAssessment` (`not_started` | `completed` | `blocked`)
2. `customerOpexApproval` (`not_requested` | `pending` | `approved` | `changes_requested` | `declined` | `invalidated_by_change`)
3. `commercialAgreement` (`not_issued` | `proposed` | `accepted` | `superseded`)
4. `invoice` (`not_issued` | `issued` | `paid` | `void`)
5. `paymentInitialization` (`not_started` | `initialized` | `failed`)
6. `paymentSettlement` (`unpaid` | `pending` | `verified` | `failed` | `expired` | `refunded` | `zero_payment_authorized`)
7. `internalPlatformAdminApproval` (`not_required` | `pending_internal_approval` | `approved` | `rejected`)
8. `provisioningAuthorization` (`blocked` | `awaiting_payment_or_entitlement` | `awaiting_internal_approval` | `authorized` | `executed` | `failed`)

**Invariants**:
- Customer OPEX estimate approval (`recordCustomerApproval`) NEVER marks payment as settled or grants provisioning authorization.
- Submitting provisioning without a verified paid or Platform-Admin-authorized zero-payment entitlement fails closed with HTTP `402` (`COMMERCIAL_ENTITLEMENT_REQUIRED`).
- For dedicated standalone infrastructure, even after verified payment settlement, `internalPlatformAdminApproval` transitions to `pending_internal_approval` and `provisioningAuthorization` remains `awaiting_internal_approval` until an authorized Platform Administrator records `approved` (`rejected` transitions `provisioningAuthorization` to `blocked` and fails closed with HTTP `403`).
- Any configuration or financial snapshot change invalidates both prior OPEX approval and any prior commercial entitlement binding.

## 5. Security, Concurrency, Retry & Audit Evidence Invariants

1. **Zero Client Pricing Trust**: Proposal totals, VAT (`7.5%`), discounts, and currencies are computed server-side from published Price Book versions only. Missing Price Book authority on HTTP proposal routes fails closed with HTTP `503` (`PRICE_BOOK_AUTHORITY_UNAVAILABLE`). Client-supplied tampering is rejected with `CLIENT_PRICE_TAMPERING_DETECTED`.
2. **Zero Client Payment Trust**: Redirect query parameters or request body flags (`paid`, `paymentConfirmed`, `bypassPayment`, `forceApprove`) are unconditionally rejected (`UNTRUSTED_PAYMENT_CONFIRMATION_FLAG`).
3. **Cross-Tenant, Cross-Customer & Cross-Application Isolation**: Every customer read, agreement acceptance, payment initialization, settlement verification, webhook reconciliation, and provisioning execution validates `customer_id`, `onboarding_application_id`, `invoice_reference`, and tenant ownership (`403`/`422`), and blocks reuse of any payment reference across entitlements (`PAYMENT_REFERENCE_ALREADY_USED`, `409`).
4. **Provider Outage Fail-Closed & Reconciliation**: Transient PSP verification errors leave both transaction and entitlement in `pending` state (HTTP `503`), never falsely marking them `verified` or destructively marking them `failed`. Duplicate callbacks/webhooks are reconciled idempotently.
5. **Single-Use Concurrency Lock with Recoverable Retry**: `assertProvisioningEntitlementValid(...)` acquires a transactional row lock (`FOR UPDATE OF e`) and binds `bound_provisioning_run_id` to the active provisioning run. Concurrent runs for the same entitlement are rejected (`ENTITLEMENT_ALREADY_CONSUMED`, HTTP `409`). If a run fails recoverably (`FAILED`), the orchestrator releases the run lock so a safe retry can proceed.
6. **Immutable Audit Evidence**: Proposals, agreement acceptances, invoice issuances, payment initializations, independent settlement verifications, webhooks, refunds, zero-payment authorizations, entitlement governance actions, CFIPRE approvals, and Orchestrator handoffs emit structured audit records.

## 6. Operational Prerequisites for Live Commissioning

Before enabling `BILLING_PAYMENTS_LIVE_ENABLED=true` in production (strictly outside AI Studio via Google Cloud Build):
1. Provision live Paystack and/or Flutterwave merchant credentials and webhook secrets in Google Cloud Secret Manager (never committed to source).
2. Publish a Finance-approved Price Book version in production PostgreSQL (Supabase central database; Cloud SQL and GCS remain strictly for standalone school instances and SCME).
3. Configure live webhook endpoints (`/api/v1/customer/commercial/webhooks/paystack`, `/api/v1/customer/commercial/webhooks/flutterwave`) and verify end-to-end sandbox + staging reconciliation, refund, and renewal flows.
4. Obtain explicit Platform Administrator / Finance / Security commissioning sign-off and execute deployment exclusively through Google Cloud Build.

## 7. Truthful 5-Tier Readiness Classification

| Capability / Control | Implemented | Automated-Test Verified | Sandbox Verified | Production Config Verified | Production Commissioned | Evidence & Honest Constraints |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| Authoritative Price Book proposal, snapshot hash, agreement immutability, invoice linkage | Yes | Yes | Yes (deterministic) | No | **No** | `endToEndCommercialBillingAndProvisioning.test.ts` (Group A), `authoritativePriceBookConsolidation.test.ts` |
| Payment initialization, independent verification, HMAC webhook reconciliation, isolation, idempotency, outage handling, refunds | Yes | Yes | Yes (sandbox/mock PSP) | No | **No** | `endToEndCommercialBillingAndProvisioning.test.ts` (Group B + Addendum); `BILLING_PAYMENTS_LIVE_ENABLED=false` |
| Commercial entitlement & zero-payment governance | Yes | Yes | Yes (deterministic) | No | **No** | `endToEndCommercialBillingAndProvisioning.test.ts` (Group C + Addendum) |
| Provisioning execution boundary (`FeatureProvisioningOrchestrator` + `/api/v1/schools/provision`) | Yes | Yes | Yes (deterministic) | No | **No** | `endToEndCommercialBillingAndProvisioning.test.ts` (Group D + Addendum), `fourUnitPlatformIntegration.test.ts` |
| CFIPRE-AIL 8-stage separation & internal approval gating | Yes | Yes | Yes (deterministic) | No | **No** | `cfipreAil.test.ts`, `endToEndCommercialBillingAndProvisioning.test.ts` (Group E + Addendum) |
| Recurring subscription lifecycle (renewal, grace period, suspension, reactivation, cancellation) | Yes | Yes | Yes (deterministic) | No | **No** | `endToEndCommercialBillingAndProvisioning.test.ts` (Phase 7), `billingRemediation.test.ts` |
| Live Paystack / Flutterwave production payment execution & live GCP infrastructure | Code ready (flag off) | Fail-closed guard verified | No live external call | No | **No** | `BILLING_PAYMENTS_LIVE_ENABLED=false`; zero live payment or infrastructure mutations performed |
| Historical database migrations (`001–091`) | Intact | Static check verified | N/A | External PG17 required | **External** | Zero historical migrations modified; no new migration required |
