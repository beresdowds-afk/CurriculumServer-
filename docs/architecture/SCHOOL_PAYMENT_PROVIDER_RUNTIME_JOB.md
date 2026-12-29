# Reusable School Payment Provider Runtime Job

> **Implementation status:** Code-level reusable runtime implementation only.
> **No GCP infrastructure, service accounts, IAM bindings, secrets, Cloud Run Jobs,
> container images, queues, schedulers, or live payment transactions have been
> provisioned or executed by this implementation.**

---

## 1. Architecture and Separation of Payment Workloads

Curriculum Server maintains three strictly separated payment workloads:

| Workload | Purpose | Code / Build Artifact | Runtime Identity |
| --- | --- | --- | --- |
| **Curriculum Billing Payments** | Platform-level subscriptions, invoices, and payments from schools to Curriculum Server | `server/billingPaymentsServer.ts`, `server/billingPaymentsProviders.ts`, `dist/billing-payments.cjs` | `billing-payments-runtime` |
| **Curriculum Payment Provider Provisioner Job** | Central control-plane onboarding, credential rotation, suspension, revocation, and health verification of school provider accounts | `server/paymentProviderProvisionerJob.ts`, `server/paymentConnectivity/providerOnboardingContract.ts`, `apps/payment-provider-provisioner/Dockerfile`, `dist/payment-provisioner.mjs` | Deployer: `payment-prov-deployer`<br>Runtime: `payment-prov-job-runtime` |
| **School Instance Payment Provisioning Service** | Creates, configures, updates, suspends, resumes, and manages per-school payment runtime Cloud Run Jobs | `apps/school-instance-payment-provisioning/server.ts`, `server/schoolPaymentProvisioning/*`, `deploy/cloud-run/school-instance-payment-provisioning-service.yaml` | Deployer: `school-payment-deployer`<br>Runtime: `school-payment-provisioner` |
| **School Payment Provider Runtime Job** *(this module)* | Reusable ongoing per-school payment operations (verification, status sync, safe retry check, reconciliation, health check) | `server/schoolPaymentRuntime/*`, `apps/school-payment-provider-runtime/Dockerfile`, `dist/school-payment-runtime.mjs` | Logical role: `school-payment-provider-runtime`<br>**Unique dedicated Google service account per school instance** |

The School Payment Provider Runtime Job MUST NOT:
- be merged with the central provisioner job;
- repurpose Curriculum Billing Payments as the school-instance transaction engine;
- receive or require `PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY`;
- access provisioning intake secrets (`curriculum-payment-intake-*`);
- perform infrastructure provisioning, IAM changes, or cross-school operations.

---

## 2. Execution Lifecycle

Each Cloud Run Job execution runs as a single bounded, tenant-scoped execution:

1. Reject immediately if `PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY` is present in the environment.
2. Parse and validate `SCHOOL_PAYMENT_RUNTIME_REQUEST_JSON` and runtime environment bounds (`TIMEOUT_MS`, `BATCH_SIZE`).
3. Resolve and verify the dedicated per-school runtime identity (`SchoolPaymentRuntimeIdentityResolver`), asserting the service account is valid, non-shared, non-central, and bound exclusively to `(tenantId, schoolId, schoolInstanceId, projectId)`.
4. Verify the short-lived execution authorization token (`SchoolPaymentRuntimeAuthVerifier`) bound to the exact request, school instance, runtime service account, provider, operation, and validity window.
5. Validate the destination Secret Manager resource name matches `(projectId, tenantId, provider)` and is NOT an `intake-` secret.
6. Check the idempotency store; return previously completed result with `status: "idempotent_replay"` for valid duplicates, or reject cross-school/mismatched reuse with `IDEMPOTENCY_KEY_CONFLICT`.
7. Confirm the requested operation is declared in `adapter.supportedOperations` (fail closed with `UNSUPPORTED_PROVIDER_OPERATION`).
8. Verify transaction ownership in the runtime store (reject cross-school transaction references with `CROSS_SCHOOL_TRANSACTION_DENIED`) and acquire an exclusive per-transaction execution lease lock.
9. Fetch the credential bundle fresh from `SecretManager` (zero cross-school or cross-execution caching, so rotated secret versions take effect automatically).
10. Execute the provider operation with per-call `AbortSignal.timeout`, bounded exponential backoff + jitter for retryable errors, and verify-before-retry protection for payment retries and ambiguous timeouts.
11. Persist updated transaction state, reconciliation checkpoint (if batching), idempotency record, and secret-redacted audit event.
12. Release lock in `finally`, emit structured secret-redacted JSON log, exit `0` on `completed` / `idempotent_replay` / `partial`, or exit `1` on failure.

---

## 3. Request Contract (`SchoolPaymentRuntimeRequest`)

Defined in `packages/shared-types/src/schoolPaymentRuntime.ts`:

- `schemaVersion`: `1`
- `operationId`, `idempotencyKey`: unique operation and replay-protection keys
- `tenantId`, `schoolId`, `schoolInstanceId`: exact school isolation boundary
- `provider`: `'paystack' | 'flutterwave' | 'opay' | 'interswitch' | 'bank_transfer'`
- `operation`: `'verify_transaction' | 'sync_payment_status' | 'retry_failed_payment' | 'verify_settlement' | 'reconcile_transactions' | 'provider_health_check'`
- `credentialSecretVersion`: versioned Secret Manager resource `projects/<PROJECT_ID>/secrets/curriculum-payment-<TENANT_UUID>-<PROVIDER>(-<12HEX>)?/versions/<N>`
- `paymentReference`, `providerTransactionId`, `expectedAmountMinor`, `currency`, `settlementId`: operation-specific target fields
- `reconciliationCursor`, `batchSize` (1..100, default 25): bounded batching and resume cursor
- `timeoutMs` (50..60000, default 10000), `retryPolicy`: bounded execution limits
- `executionContext`: `correlationId`, `triggeredBy`, `executionAttempt`, `logicalWorkload: 'school-payment-provider-runtime'`, `runtimeServiceAccountEmail`, `projectId`, `authorizationId`, `authorizedAt`, `expiresAt`

Raw provider secrets, API keys, webhook secrets, or `PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY` are never part of the contract.

---

## 4. Provider Adapter Contract (`SchoolPaymentRuntimeProviderAdapter`)

Defined in `server/schoolPaymentRuntime/schoolPaymentRuntimeAdapters.ts`:

- Strictly allowlists HTTPS provider hostnames per provider (`ALLOWED_PROVIDER_HOSTS`) to prevent SSRF or credential redirection.
- Reuses existing verified provider API contracts from `server/billingPaymentsProviders.ts` and `server/paymentConnectivity/liveProviderAdapters.ts`.
- Declares `supportedOperations` explicitly and fails closed with `UNSUPPORTED_PROVIDER_OPERATION` where no verified provider API exists in this repository:

| Provider | Verify / Sync / Retry Check / Reconcile / Health | Standalone `verify_settlement` |
| --- | --- | --- |
| `paystack` | Supported (`api.paystack.co`) | Not enabled (fails closed) |
| `flutterwave` | Supported (`api.flutterwave.com`; requires numeric transaction ID) | Not enabled (fails closed) |
| `opay` | Supported (`cashierapi.opayweb.com`, `liveapi.opaycheckout.com`) | Not enabled (fails closed) |
| `interswitch` | Supported (`passport.interswitchng.com`, `webpay.interswitchng.com`; requires `expectedAmountMinor`) | Not enabled (fails closed) |
| `bank_transfer` | Not enabled (no single bank API; fails closed) | Not enabled (fails closed) |

No live provider endpoints were invented.

---

## 5. Tenant Isolation Model

Isolation is enforced across five independent layers:
1. **Identity Layer**: Dedicated runtime service account per school instance; `FORBIDDEN_SHARED_RUNTIME_SA_PREFIXES` blocks central/platform/deployer/shared identities.
2. **Environment Binding Layer**: Job env (`SCHOOL_TENANT_ID`, `SCHOOL_ID`, `SCHOOL_INSTANCE_ID`, `GCP_PROJECT_ID`, `SCHOOL_RUNTIME_SA_EMAIL`) must exactly match the request payload.
3. **Authorization Layer**: HMAC execution token binds the exact school, instance, service account, secret version, provider, and operation.
4. **Secret Layer**: Secret resource path must match `(projectId, tenantId, provider)` and must not be an `intake-` secret. No cross-school caching exists.
5. **Transaction & Idempotency Layer**: Every transaction read/update checks `(tenantId, schoolId, schoolInstanceId, provider)`. Idempotency keys are bound to the originating school and operation.

---

## 6. Identity Resolution Model

Implemented in `server/schoolPaymentRuntime/schoolPaymentIdentityResolver.ts` and registered as a **logical pattern** (not a single shared live SA) in:
- `server/security/identityAndWifGovernance.ts` (`SCHOOL_PAYMENT_RUNTIME_LOGICAL_WORKLOAD_PATTERN`)
- `server/csiime/iamSpecificationRegistry.ts` (`SCHOOL_PAYMENT_RUNTIME_PER_SCHOOL_IAM_TEMPLATE`)

The existing `payment-provider-runtime` / `payment-prov-job-runtime` identities are preserved strictly as pattern references or central provisioner identities and are explicitly rejected for school runtime execution.

---

## 7. Secret Access Model

- Reuses `GoogleRuntimeTokenProvider` and `GoogleSecretManager` from `server/security/googleRuntimeAuth.ts` (zero duplicate Secret Manager client; extracted during Phase 4 retirement of `server/paymentProviderProvisioning.ts`).
- Reads destination secrets strictly by pinned version reference on every execution.
- Rotated credentials take effect on the next job execution without code changes or redeployment.
- All logs, audit events, and error messages pass through `redactSecrets()` to remove raw credential values, Bearer/Basic headers, and known provider secret key prefixes.

---

## 8. Retry and Idempotency Behavior

- **Idempotency**: Duplicate requests carrying the same `idempotencyKey` for the same school and operation return the stored result (`status: "idempotent_replay"`) without re-calling the provider. Reuse across a different school or operation fails with `IDEMPOTENCY_KEY_CONFLICT`.
- **Concurrency Lock**: Per-transaction lease lock (`tx:<tenantId>:<schoolId>:<schoolInstanceId>:<paymentReference>`) rejects overlapping executions on the same transaction with `CONCURRENT_EXECUTION_CONFLICT`.
- **Bounded Exponential Backoff + Jitter**: Configurable via `retryPolicy` (capped at 5 attempts, 30s max delay, 0.5 jitter ratio).
- **Verify-Before-Retry Safety Invariant**:
  - `retry_failed_payment` ALWAYS verifies provider status before any retry action.
  - If already `settled`, it reconciles locally and does NOT retry/re-charge.
  - If still `pending`, it aborts with `RETRY_ABORTED_STILL_PENDING`.
  - If an adapter's `retryFailedPayment` times out ambiguously, the orchestrator immediately runs a post-timeout `verifyTransaction` check before deciding the outcome.

---

## 9. Error Handling and Recovery

Errors carry both a stable `code` and a `classification`:
- `retryable`: HTTP 429, HTTP 5xx (excluding 504), transient network failures, concurrent lock conflict.
- `ambiguous_provider_timeout`: `AbortError`/`TimeoutError`, HTTP 408/504 — requires verify-before-retry.
- `non_retryable`: validation, identity, authorization, cross-tenant, credential, unsupported-operation, and HTTP 400/401/403/404 errors — stop immediately with zero retries.

Reconciliation persists its checkpoint cursor after each successfully verified item. If an item fails mid-batch or additional pages remain, the job returns `status: "partial"` with `nextCursor` so the next scheduled execution resumes without duplicating already-reconciled records.

---

## 10. Future Infrastructure Provisioning Requirements (Not Yet Provisioned)

The following must be provisioned separately through governed infrastructure workflows before any school runs this job in production:

1. **Build & Pin Container Image**: Build `apps/school-payment-provider-runtime/Dockerfile` via governed Cloud Build and pin the immutable `@sha256:` digest in each rendered school manifest.
2. **Per-School Service Accounts**: Create one dedicated IAM service account per school instance (following `SCHOOL_PAYMENT_RUNTIME_PER_SCHOOL_IAM_TEMPLATE`); verify zero user-managed JSON keys.
3. **Resource-Scoped Secret Manager Grants**: Grant `roles/secretmanager.secretAccessor` solely on that school's destination payment secret(s) and its dedicated `school-pay-auth-<school-slug>` secret. Never grant `PAYMENT_PROVIDER_CONTRACT_SIGNING_KEY`, intake secrets, or project-wide secret access.
4. **Durable Runtime Store Wiring**: Implement and inject a PostgreSQL-backed `SchoolPaymentRuntimeStore` running under `withTenantTransaction` RLS (with dedicated least-privilege database credentials per school instance). The standalone entrypoint intentionally fails closed with `RUNTIME_STORE_NOT_CONFIGURED` until a durable store is wired.
5. **Cloud Run Job Deployment**: Render `deploy/cloud-run/school-payment-provider-runtime-job.template.yaml` per school instance with its unique SA, tenant/school env vars, and immutable image digest.
6. **Scheduling & Invocation**: Configure school-scoped Cloud Scheduler / Cloud Tasks / dispatcher IAM (`roles/run.invoker` or job-scoped `run.jobs.run`) using short-lived signed `SCHOOL_PAYMENT_RUNTIME_AUTH_TOKEN` values.
7. **Provider Sandbox Certification**: Certify each enabled provider adapter against official sandbox accounts (and keep `bank_transfer` and standalone `verify_settlement` disabled until approved APIs are implemented and verified).

---

## 11. Architecture Amendment: School-Administered Credential Installation & SCME Governance

This platform strictly enforces a **five-component payment & credential boundary**:

1. **Curriculum Server Platform Billing Payments** (`billing.*`) — platform subscriptions from schools to Curriculum Server.
2. **Central Curriculum Payment Provider Provisioner Job** (`server/paymentProviderProvisionerJob.ts`) — centrally governed provisioning; never a bypass around SCME.
3. **SCME** (`server/scme/schoolPaymentCredentialService.ts`, `src/db/scme-migrations/006_school_payment_provider_credentials.sql`) — authoritative security boundary for encrypted school payment-provider credential storage, Cloud KMS envelope encryption, school ownership checks, verification, rotation, rollback protection, local-only suspension/revocation/disconnect, independent webhook signing secret verification, and immutable audit logging on the dedicated SCME Cloud SQL database (`curriculum_scme`).
4. **School Payment Provider Runtime Service** (`server/schoolPaymentRuntime/schoolPaymentRuntimeProvisioningService.ts`) — manages per-school runtime Job identity bindings and issues short-lived signed SCME workload assertions (`scme_spw_v1.*`, TTL <= 120s) strictly scoped to a single school, environment, provider, and operation. Never stores credentials.
5. **Reusable School Payment Provider Runtime Job** (`server/schoolPaymentRuntime/schoolPaymentRuntimeService.ts`, `schoolPaymentRuntimeJob.ts`) — retrieves active school credentials strictly through SCME's authorized runtime client (`ScmeRuntimeCredentialClient`) and fails closed whenever SCME authorization, Cloud KMS decryption, or database persistence fails.

### Authenticated School Administration Surface
- Backend API: `server/schoolPaymentRuntime/schoolPaymentCredentialsRoutes.ts` mounted under `/api/v1/school-payment-credentials/*`.
- Frontend UI: `src/components/SchoolPaymentProvidersPanel.tsx` integrated into `src/components/AccountManagementTab.tsx` via `src/services/schoolPaymentCredentialsClient.ts`.
- Plaintext secrets are encrypted immediately upon submission inside SCME, never stored in school application tables or browser storage, and never returned by any API endpoint, log line, error message, or audit record.

