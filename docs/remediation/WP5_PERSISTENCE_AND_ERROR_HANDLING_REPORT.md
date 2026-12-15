# WP5 Durable Persistence Enforcement, HTTP Error Handling & Messaging Observability Report (Workstreams B, C & D)

- **Workstreams**: WP5 Workstream B (Durable Persistence Guards), Workstream C (Consistent Safe HTTP 503 Error Mapping), Workstream D (Messaging Nonblocking Failure Observability)
- **Repository**: `beresdowds-afk/CurriculumServer-`
- **Provenance**: Original baseline `d0f9fab2795029c2a9b0a81da19b7b9835209655`; reported GitHub `origin/main` `6c6062e01f6048bdb7d01f79fe4f51f70e6ba206` (includes WP4 + WP5 Wave-1; historical local WP4 commit `86f7635c6ac8bf2dd777b6903918beb672db1bd6` was not pushed to remote); finalized with WP5 Wave-2 + Part A post-implementation remediation.
- **Verification Status**: **PASS — Part A Acceptance Gate Passed (`WP5_POST_IMPLEMENTATION_REMEDIATION_REPORT.md`)**

---

## 1. Workstream B — Durable Persistence Guard Enforcement (Zero Mutation-Before-Guard)

### 1.1 WP4-Guarded Engines Remediated for Upfront Guard Ordering (`7` Engines)

In WP4, several engines checked `assertDurablePersistenceAllowed(...)` inside `save*()` after already mutating in-memory records or executing side effects. WP5 moved guard enforcement ahead of every state mutation and external/executor side effect:

| Engine | WP5 Remediation | Verified Zero-Mutation Proof |
|---|---|---|
| `ProductionHardeningEngine` | `executeWithIdempotency` asserts `assertDurablePersistenceAllowed` **before** incrementing `cached.callCount`, invoking `executor()`, or writing `this.idempotencyStore`. | `executorCalls === 0`, no `idempotency_keys.json` created. |
| `ServerAcademicPersistenceEngine` | Upfront guard at entry of `saveTextbook`, `saveQuestion`, `createJob`, `updateJobProgress`, `recordUsage`, and `addReviewRecord`. | Jobs, textbooks, usage totals, and reviews completely unchanged after `503` throw. |
| `InstanceLifecycleManager` | Upfront guard at entry of `transitionState`, `upgradeVersion`, `rollbackVersion`, `planMigration`, `executeMigration`, `rollbackMigration`, `submitCustomerRequest`, and `resolveCustomerRequest` (before mutating records or mirroring `setTenantStatus`). | Governed instances and customer requests unchanged after `503` throw. |
| `ServerAuditLedger` | Guarded `initializeLedger()`, `recoverInterruptedCheckpointWrites()`, and `resetLedgerForTesting()` (alongside upfront guard in `logPlatformAction` and constructor skipping local dir/genesis creation in production without PostgreSQL). | Neither directory nor `ledger.jsonl` created; `initializeLedger()`, `logPlatformAction()`, and uninitialized `getAuditRecords()` all fail closed (`503`). |
| `CommercialPlatformEngine` | Added `assertPersistenceWritable()` upfront across all `20` mutating methods (price book, schedules, tax, promo, overage, acquisitions, subscriptions, invoices, WHT, wallets, usage events). | Tenant profile, usage events, and wallets completely unchanged after `503` throw. |
| `BillingRemediationEngine` | Added `assertPersistenceWritable()` upfront across all `18` mutating methods (acquisitions, checkout return, lease-to-own, subscriptions, PAYG obligations, payments, webhooks, refunds). | Tenant billing summary and acquisitions unchanged after `503` throw. |
| `PaygServiceBillingEngine` | Added `assertPersistenceWritable()` upfront across all `21` mutating methods (registrations, tariffs, consumption/reversal, reconciliation, domains, vehicle tracking, consolidated invoices, scheduled jobs). | Tariffs and consumption events unchanged after `503` throw. |

### 1.2 Legacy JSON Managers Hardened (`7` Managers)

All `7` remaining legacy JSON managers were hardened so production (`NODE_ENV=production`) skips local disk seeding/writes on construction and read paths, preserves RBAC validation order, and fails closed with `DurablePersistenceUnavailableError` before mutating in-memory state:

1. `CostGovernanceManager` (`loadPersistence` skips local disk in prod; guarded `savePersistence`, `recordUsageTelemetry`, `updateBudgetQuota`).
2. `InterSchoolTransferManager` (constructor skips local disk in prod; guarded `savePersistence`, `submitTransfer`, `reviewTransfer`).
3. `ServerSchoolManager` (`loadPersistence` skips local disk in prod; `getStudentsByTenant` returns `[]` instead of synthesizing/writing demo students in prod; guarded `saveTenants`, `saveStudents`, `provisionTenant`, `toggleTenantStatus`, `setTenantStatus`).
4. `SchoolGovernanceManager` (constructor skips local disk in prod; guarded `savePersistence`, `getOrCreateHierarchy` on creation, and `appointPrincipal`, `appointIctTechnician`, `togglePrincipalDualRole`, `setProprietorDoublesAsPrincipal` immediately after RBAC checks).
5. `CustomerOnboardingManager` (`loadPersistence` skips local disk in prod; guarded `savePersistence`, `createInstanceRequest`, `reviewCustomArchitecture`, `executeProvisioning` with explicit `DurablePersistenceUnavailableError` rethrow in `catch`, and `runVerificationChecklist`).
6. `ServerNerdcUpdateManager` (constructor & `loadState` skip local dir/seed writes in prod; guarded all `6` `save*()` methods and all `10` mutating methods).
7. `HomepageEngineManager` (constructor initializes default platform footers in memory without local writes in prod; `bootstrapInstanceIfRegistered` skips local writes in prod [duplicate nested guard cleaned up in Part A]; guarded all `5` `save*()` methods, `logAudit()`, and all `7` mutating methods immediately after RBAC checks).

---

## 2. Workstream C — Consistent Safe HTTP 503 Error Handling

Created `server/security/httpErrorMapper.ts` and wired it across all route layers:

- **Canonical Production 503 Response**:
  ```json
  {
    "success": false,
    "code": "DURABLE_PERSISTENCE_UNAVAILABLE",
    "error": "Durable persistence is temporarily unavailable. This operation requires a configured durable storage backend."
  }
  ```
- **Zero Information Leakage**:
  - Removed raw `err.message` exposure on `DurablePersistenceUnavailableError` in `server/commercial/commercialRoutes.ts` (previously leaked internal `storagePath`).
  - Removed `detail: err.message` exposure on audit ledger routes and raw `err.message` exposure on `/api/v1/server/audit-logs` and `/api/v1/curriculum/evidence/:id/verify` in `server.ts` (Part A remediation).
  - Hardened `sanitizeClientErrorMessage()` to strip accidental stack frames (`at ... (...)`), absolute filesystem paths (`/app/`, `/tmp/`, `/var/`, `/usr/`, `/home/`, Windows drive paths), PostgreSQL connection URIs (`postgres://`, `postgresql://`), `Bearer` tokens, high-risk API key prefixes (`sk_live_`, `pk_live_`, `sbp_`, `sb_secret_`, `AIza`, `ghp_`), and `password=`/`secret=`/`api_key=`/`token=` credential assignments from both client responses and internal `console.error` output.
  - Unexpected `500` errors log sanitized summaries internally with correlation ID and return `SAFE_INTERNAL_ERROR_CLIENT_MESSAGE`.
- **Route Coverage**:
  - `server/commercial/commercialRoutes.ts`: `handleCommercialError` delegates `DurablePersistenceUnavailableError` to `sendDurablePersistenceUnavailable`.
  - `server/homepageRoutes.ts`: `mapManagerErrorStatus` maps `DurablePersistenceUnavailableError` to HTTP `503` before `4xx` domain mapping while preserving `401 UNAUTHENTICATED`, `403 ACCESS_DENIED`, `404 NOT_FOUND`, `409 CONFLICT`, and `400 VALIDATION_ERROR`.
  - `server.ts`: Wired `handleRouteError` / `sendDurablePersistenceUnavailable` across NERDC curriculum (including `/api/v1/curriculum/evidence/:id/verify`), academic persistence, control-plane audit ledger (including `/api/v1/server/audit-logs`), school tenant, customer onboarding, instance lifecycle/migrations/self-service, security drills, and cost governance routes, and mounted `app.use(expressGlobalErrorHandler)` right before `app.listen(...)` (preserving Express `400 INVALID_JSON_PAYLOAD` for malformed JSON).

---

## 3. Workstream D — Messaging Nonblocking Behaviour & Reconciliation Observability

Refactored `server/messaging/cmagCommercialUsageBridge.ts` (`96.58%` line coverage, `100.00%` function coverage) and `server/messaging/deliveryEngine.ts`:

1. **Isolated Engine Error Boundaries**: Separated `commercialEngine.recordUsageEvent(...)` and `paygEngine.ingestSmsUsageEvent(...)` / `ingestWhatsAppUsageEvent(...)` into independent `try/catch` blocks so failure in one engine never skips or masks the other and **never** throws or interrupts SMS/WhatsApp message delivery.
2. **Structured Reconciliation Metadata**: Extended `CmagUsageRecordResult` with:
   - `commercialPersistenceFailed`, `commercialPersistenceErrorCode`, `commercialPersistenceErrorMessage`
   - `paygPersistenceFailed`, `paygPersistenceErrorCode`, `paygPersistenceErrorMessage`
   - `reconciliationRequired`
3. **Safe Structured Logging & Fault-Tolerant Callback Hook**:
   - Exported `CmagCommercialPersistenceFailureContext` and `CmagUsageBridgeOptions` (`onCommercialPersistenceError`).
   - Added `onCommercialPersistenceError` to `CmagDeliveryUsageBridgeDeps` in `server/messaging/deliveryEngine.ts` and forwarded it at both `recordIdempotentCmagUsage(...)` call sites.
   - Redacted `Bearer` tokens, API keys/secrets, and container paths from failure error messages before emitting structured `console.warn` logs or invoking the callback.
   - Wrapped callback execution in its own `try/catch` so even an unhealthy observability sink cannot disrupt message delivery.

---

## 4. Verification Summary

- `server/wp5PersistenceAndHttpErrors.test.ts`: **9/9 PASS**
  - Zero mutation-before-guard across all `7` WP4 guarded engines (`5` tests) and all `7` legacy JSON managers (`1` test).
  - End-to-end Express HTTP verification across `createCommercialRouter`, `createHomepageRouter`, `handleRouteError`, and `expressGlobalErrorHandler` (`503`, `401`, `403`, `400`, `500`, zero path/stack leaks).
  - Direct `recordIdempotentCmagUsage` (SMS + WhatsApp, throwing callback resilience, non-production happy path) and end-to-end `CmagDeliveryEngine.dispatchOneTenant` in `NODE_ENV=production` (`2` tests).
- `server/wp4IntegrationAndPersistence.test.ts`: **9/9 PASS** (zero regression).
- Coverage on new/updated WP5 security & bridge modules:
  - `server/security/durablePersistenceGuard.ts`: `100.00%` lines, `88.89%` branches, `100.00%` functions
  - `server/messaging/cmagCommercialUsageBridge.ts`: `96.58%` lines, `51.76%` branches, `100.00%` functions
  - `server/security/httpErrorMapper.ts`: `90.50%` lines, `46.15%` branches, `100.00%` functions
