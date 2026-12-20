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

## 4. State Machines & CFIPRE 8-Stage Separation

### Commercial Entitlement Lifecycle
- `proposal_status`: `proposed` -> `accepted` (immutable) | `superseded` (only prior unaccepted proposals)
- `settlement_status`: `unpaid` -> `pending` -> `verified` | `failed` | `refunded` (or `zero_payment_authorized`)
- `entitlement_status`: `inactive` -> `active` -> `suspended` | `revoked` | `expired`

### CFIPRE-AIL 8-Stage Lifecycle Separation
CFIPRE-AIL explicitly tracks and separates:
1. `requirementsCapture`
2. `infrastructureRecommendation`
3. `opexEstimate`
4. `customerOpexApproval` (customer UI confirmation of OPEX estimate ONLY)
5. `commercialAgreement`
6. `invoiceIssuance`
7. `paymentSettlement`
8. `provisioningAuthorization`

**Invariant**: Customer OPEX estimate approval (`recordCustomerApproval`) NEVER marks payment as settled or grants provisioning authorization. Submitting provisioning without a verified paid or authorized zero-payment commercial entitlement fails closed with HTTP `402` (`COMMERCIAL_ENTITLEMENT_REQUIRED`). Any configuration or financial snapshot change invalidates both prior OPEX approval and any prior commercial entitlement binding.

## 5. Security, Concurrency, and Failure Invariants

1. **Zero Client Pricing Trust**: Proposal totals, VAT (`7.5%`), discounts, and currencies are computed server-side from published Price Book versions only. Client-supplied tampering is rejected with `CLIENT_PRICE_TAMPERING_DETECTED`.
2. **Zero Client Payment Trust**: Redirect query parameters or request body flags (`paid`, `paymentConfirmed`, `bypassPayment`, `forceApprove`) are unconditionally rejected (`UNTRUSTED_PAYMENT_CONFIRMATION_FLAG`).
3. **Cross-Tenant & Cross-Customer Isolation**: Every customer read, agreement acceptance, payment initialization, settlement verification, and provisioning execution validates strict `customer_id` and `onboarding_application_id` ownership (`403`).
4. **Provider Outage Fail-Closed**: Transient PSP verification errors leave both transaction and entitlement in `pending` state (HTTP `503`), never falsely marking them `verified` or destructively marking them `failed`.
5. **Single-Use Concurrency Lock with Recoverable Retry**: `assertProvisioningEntitlementValid(...)` acquires a transactional row lock (`FOR UPDATE OF e`) and binds `bound_provisioning_run_id` to the active provisioning run. Concurrent runs for the same entitlement are rejected (`ENTITLEMENT_ALREADY_CONSUMED`, HTTP `409`). If a run fails recoverably (`FAILED`), the orchestrator releases the run lock so a safe retry can proceed.
6. **Human Governance Preservation**: Dedicated Cloud SQL infrastructure and institutional verification retain mandatory Platform Administrator / PIAM approval even after verified payment settlement.

## 6. Truthful Readiness Classification

| Capability / Control | Readiness Classification | Evidence & Constraints |
| :--- | :--- | :--- |
| Authoritative Price Book proposal, snapshot hash, agreement immutability, invoice linkage | **Implemented & Automated-Test Verified** | `server/commercial/endToEndCommercialBillingAndProvisioning.test.ts` (Groups A–F) |
| Payment initialization, independent verification, HMAC webhook reconciliation, idempotency, outage pending handling, refunds | **Implemented, Automated-Test & Sandbox-Mock Verified** | Verified via deterministic sandbox/mock PSP adapter; zero live provider API calls or credentials |
| Commercial entitlement & Provisioning Orchestrator execution-boundary enforcement | **Implemented & Automated-Test Verified** | `server/commercial/endToEndCommercialBillingAndProvisioning.test.ts`, `server/fourUnitPlatformIntegration.test.ts` |
| CFIPRE-AIL 8-stage separation & fail-closed `COMMERCIAL_ENTITLEMENT_REQUIRED` gate | **Implemented & Automated-Test Verified** | `server/cfipre/cfipreAil.test.ts` (Scenarios 1–14), `server/commercial/endToEndCommercialBillingAndProvisioning.test.ts` |
| Live Paystack / Flutterwave payment execution in production | **Not Commissioned (`BILLING_PAYMENTS_LIVE_ENABLED=false`)** | Intentionally fail-closed until live merchant credentials, webhook secrets, staging reconciliation, and production commissioning sign-off are completed |
| Production database migrations | **No New Migration Required** | Existing migrations `001–089` (including `069`, `083`, `084`, `086`) remain completely unmodified |
