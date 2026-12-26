# Curriculum Server — F0/SIRAT and SCME Security Boundary Management Integration

**Document Status:** Production Readiness Architecture, Implementation & Verification Record  
**GCP Project:** `curious-subject-477114-e4` (`797788066041`) — Primary Region: `europe-west1`  
**Backend Runtime Identity:** `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`  
**Dedicated SCME Database:** Cloud SQL PostgreSQL 17 instance `curriculum-scme-pg17`, database `curriculum_scme`, runtime role `scme_runtime_user`  
**CI/CD Plane:** Google Cloud Build only (no GitHub Actions)

---

## 1. Authoritative Responsibility Chain & Security Model

This integration establishes an enforceable, non-overlapping security boundary between the platform's **Secrets and Cryptographic Management Engine (SCME)** and **F0/SIRAT** (School Instance IAM and Authentication):

```text
Central IAM / PIAM / CS-IIME
        │  (governs platform operators, dual-control approvals, infrastructure execution)
        ▼
      SCME  (dedicated Cloud SQL PG17 `curriculum_scme` + Google Cloud Secret Manager / KMS)
        │  (governs school security DB credentials, school crypto keys, tenant-bound workload
        │   bindings, fail-closed access policies, overlap-safe rotation, immediate revocation)
        ▼
    F0 / SIRAT  (school-local IAM, authentication, MFA, RBAC, sessions, OIDC state)
        │  (consumes SCME-governed credentials via bounded local lease; never stores auth
        │   records in SCME; never relies on SCME on the per-login critical path)
        ▼
School Users / Memberships / Roles / Permissions / Sessions  (approved school database)
        │
        ▼
F1–F15 and Authorized School Features  (gated on F0/SCME commissioning + commercial entitlements)
```

### Non-Duplication Guarantee
- **Zero duplicate secret engines** were created; all secret/key lifecycle, access policy evaluation, workload bindings, and revocation signaling extend `server/scme/`.
- **Zero duplicate school IAM engines** were created; all school-local authentication, session revocation, OIDC state protection, and provisioning checks extend `server/authorization/siratAuthService.ts` via the dedicated boundary consumer `server/authorization/f0ScmeSecurityBoundary.ts`.
- **Zero duplicate provisioning or feature engines** were created; commissioning and activation gates extend `server/provisioning/unifiedLifecycleCoordinator.ts` and `server/features/featureLifecycleService.ts`.

---

## 2. Strict Boundary & Database Topology Separation

| Domain | Authoritative Engine | Backing Datastore | Strictly Prohibited Crossings |
| --- | --- | --- | --- |
| Central Platform IAM & Provisioning Control Plane | Central IAM / PIAM / CS-IIME / Unified Lifecycle Coordinator | Central Supabase PostgreSQL (`src/db/migrations/001`–`099`) | Must never hold plaintext school secret/key material. |
| Secrets & Cryptographic Governance | SCME (`server/scme/`) | Dedicated SCME Cloud SQL PG17 (`curriculum-scme-pg17` / `curriculum_scme`, `src/db/scme-migrations/001`–`004`) + Google Secret Manager | Must **never** store school user accounts, password hashes, MFA secrets, school roles, or school user sessions. Must **never** accept school-facing or browser requests on `/api/v1/scme/access/authorize`. |
| School-Local Identity, Auth, MFA, RBAC & Sessions | F0/SIRAT (`server/authorization/`) | Approved School Database (dedicated Cloud SQL or RLS-isolated school PostgreSQL) | Must **never** connect to `curriculum_scme`, `curriculum-scme-pg17`, or use `scme_runtime_user`, `scme_migrator`, or `scme_audit_writer`. Validated at code level (`validateSchoolSecurityDatabaseBoundary`) and enforced by PostgreSQL `CHECK` constraints in migration `099`. |
| Commercial Entitlements & Feature Activation | Commercial Entitlements + `FeatureLifecycleService` | Central Control Plane + School Instance State | F1–F15 features cannot activate (`enable` / `mark_operational` / `assertInstanceFeatureActive`) unless F0/SIRAT + SCME commissioning is `active` and non-revoked. |

---

## 3. Initial Repository Gaps Identified & Remediated

1. **Historical SCME implicit-allow on zero matching policies (`server/scme/scmeService.ts`):** Previously, `authorizeAccess()` only checked policy rules if a matching policy happened to exist, silently permitting access when no policy was configured. **Remediated:** `authorizeAccess()` now fails closed with `SCME_ACCESS_POLICY_REQUIRED` when zero active policies match and `SCME_ACCESS_POLICY_AMBIGUOUS` when conflicting PIAM policies match; `TENANT`-scoped credentials reject wildcard (`tenantId: null`) policies and require explicit non-empty `allowedPurposes`.
2. **Unverified caller-supplied `tenantId` in SCME authorization:** Callers could self-declare `tenantId` without cryptographic proof binding the workload to a commissioned school instance. **Remediated:** Implemented `server/scme/f0WorkloadBinding.ts` (`scme_wba_v1.*` HMAC-SHA256 signed tenant-bound workload assertions verified against registered, active `ScmeSchoolWorkloadBindingRecord` records in SCME). Cross-tenant, cross-instance, forged, expired, suspended, or revoked assertions fail closed with `SCME_CROSS_TENANT_DENIED`, `SCME_TENANT_BINDING_REQUIRED`, `SCME_WORKLOAD_BINDING_SUSPENDED`, or `SCME_WORKLOAD_BINDING_REVOKED`, emitting critical security alerts.
3. **Missing F0/SIRAT registered SCME integration and consumer lifecycle:** No `f0-sirat` integration record, local bounded-lease consumer, overlap-safe school crypto wrapper, or immediate revocation hook existed. **Remediated:** Seeded `int_f0_sirat` (`serviceName: 'f0-sirat'`, `allowedClassifications: ['TENANT']`, `adapterMode: 'tenant_bound_workload_assertion'`) and created `server/authorization/f0ScmeSecurityBoundary.ts` wired into `SiratAuthService`.
4. **Provisioning & F1–F15 feature lifecycle lacked F0/SCME commissioning gate:** Mode A provisioning and `FeatureLifecycleService` did not verify SCME-backed F0 commissioning before declaring a school operational or enabling downstream features. **Remediated:** Added mandatory `f0ScmeSecurityBoundaryVerified` gate to `ActivationGateChecklist` and `UnifiedSchoolLifecycleCoordinator`, and wired `assertSchoolF0Commissioned` into `FeatureLifecycleService`.

---

## 4. Tenant-Bound Workload Identity & Fail-Closed SCME Policy Model

### 4.1 Signed Workload Assertions (`server/scme/f0WorkloadBinding.ts`)
- Consuming service identifier: `f0-sirat` (`int_f0_sirat`).
- Approved purposes:
  - `f0_sirat_security_db_access` (school security database credential)
  - `f0_sirat_crypto_signing` (school token/session/assertion HMAC signing)
  - `f0_sirat_crypto_encryption` (school OIDC PKCE state / sensitive auth payload AES-256-GCM encryption)
- Header / transport: `x-scme-workload-assertion` (internal backend-to-SCME only; `/api/v1/scme/access/authorize` remains strictly blocked with HTTP `403` on the human-admin proxy `server/scme/scmeBackendProxy.ts`).
- Every assertion binds `bindingId`, `tenantId`, `schoolId`, `applicationInstanceId`, `workloadIdentity`, `consumingService`, `environment`, `purpose`, `iat`, `exp`, and `jti`.
- Verification checks signature authenticity (timing-safe comparison), expiry, workload identity, consuming service, environment, purpose, and exact match against an `active` `ScmeSchoolWorkloadBindingRecord` owned by the same `(tenantId, schoolId, applicationInstanceId)`.

### 4.2 Fail-Closed Access Policies (`server/scme/scmeService.ts`)
- `authorizeAccess()` enforces:
  1. Integration active + `allowedClassifications.includes(cred.ownerClassification)` + allowed `credentialType`.
  2. Verified tenant workload binding & signed assertion for `f0-sirat`, any caller supplying `workloadAssertion`, or any `TENANT` school security credential (`database_password`, `encryption_key`, `internal_signing_key`).
  3. At least one active `ScmeAccessPolicy` matching consuming service, environment, credential type, exact non-null `tenantId` (for `TENANT` credentials), and non-empty `allowedPurposes` containing the requested purpose.
  4. Zero ambiguous conflicting `requirePiam` policy matches.
  5. PIAM approval consumption when required by policy.
  6. Re-verification of credential active status, expiry, and workload binding active status inside `resolveSecretValue()`.

---

## 5. School Commissioning, Mode A Provisioning & Downstream Feature Gates

### 5.1 Commissioning (`F0ScmeSecurityBoundaryManager.commissionSchoolSecurityBoundary`)
- Validates school database boundary (`validateSchoolSecurityDatabaseBoundary`) — immediately rejects any reference to `curriculum_scme`, `curriculum-scme-pg17`, or SCME DB roles.
- Idempotently registers:
  1. School workload binding (`control_plane.scme_school_workload_bindings`).
  2. School-scoped security database credential (`database_password`, `TENANT` scope, `secret_manager` backend).
  3. School-scoped cryptographic master key (`encryption_key`, `TENANT` scope, `secret_manager` backend).
  4. Explicit tenant-scoped SCME access policies for `f0_sirat_security_db_access`, `f0_sirat_crypto_signing`, and `f0_sirat_crypto_encryption`.
- Executes bootstrap verification (`bootstrapSchoolInstance`) to prove authorized secret resolution works before recording commissioning status `active`.
- Retries with the same `(tenantId, schoolId, applicationInstanceId)` return the existing `bindingId`, `dbCredentialId`, and `cryptoCredentialId` without creating duplicates.

### 5.2 Mode A Provisioning Gate (`server/provisioning/unifiedLifecycleCoordinator.ts`)
- `ActivationGateChecklist.f0ScmeSecurityBoundaryVerified` is mandatory for all Mode A school instantiations.
- During the `sirat_and_central_iam` stage, if `commissionF0ScmeSecurityBoundary` fails or is unverified, the run fails closed into `partially_completed` with `f0ScmeSecurityBoundaryVerified.passed = false`, preventing `activation_pending` and `operational` transitions.
- Resuming the run after remediation completes commissioning, passes the gate, and enables verified admin activation.

### 5.3 F1–F15 Downstream Gate (`server/features/featureLifecycleService.ts`)
- `FeatureLifecycleService.assertInstanceFeatureActive()` and `transitionFeature()` (`enable`, `mark_operational`) call `f0ScmeBoundary.assertSchoolF0Commissioned(tenantId, applicationInstanceId)` whenever the boundary manager is wired.
- Uncommissioned, suspended, or revoked schools fail closed with `FeatureLifecycleError('DEPENDENCY_ERROR', ..., 422)`.

---

## 6. Runtime Local Authentication, Bounded Leases & SCME Outage Resilience

- **Ordinary school user logins are strictly local to F0/SIRAT:**
  - `bootstrapSchoolInstance()` acquires bounded-TTL leases from SCME and populates an in-memory per-school security context containing derived subkeys (`HKDF-SHA256` domain-separated signing & encryption keys per version) and the school DB credential lease.
  - `resolveLocalSecurityContext()` serves all subsequent school authentication, MFA, RBAC, OIDC state encryption, and session signing operations from the local bounded lease with **zero SCME network calls**.
- **Temporary SCME outage behavior:**
  - While the local lease is unexpired, `resolveLocalSecurityContext()` continues operating in `local_cache_resilient` mode even if SCME is unreachable.
  - Once the bounded lease expires and SCME remains unreachable, `resolveLocalSecurityContext()` fails closed (`F0_SCME_LEASE_EXPIRED`) rather than extending credentials indefinitely or falling back to hardcoded defaults.
  - Cold startup with SCME unavailable fails closed (`F0_SCME_BOOTSTRAP_UNAVAILABLE`).

---

## 7. Overlap-Safe Key/Credential Rotation & Immediate Revocation

### 7.1 Overlap-Safe Rotation
- `F0ScmeSecurityBoundaryManager.rotateSchoolSecurityCredential()` rotates a school's `database` or `crypto` credential through SCME (`startRotation` -> `completeRotation`) with dual-control PIAM approval in `PRODUCTION`.
- School-scoped cryptographic payloads carry version prefixes and tenant/instance authenticated data:
  - Encryption: `f0v<version>.<iv>.<ciphertext>.<authTag>` using AES-256-GCM with AAD `${tenantId}:${schoolId}:${applicationInstanceId}:v${version}`. Ciphertext generated for School A cannot be decrypted by School B even if copied verbatim.
  - Signing: `f0s<version>.<hmacSha256Hex>` bound to school context.
- During the overlap window, newly issued tokens/ciphertexts use version `N+1` while existing tokens/ciphertexts signed/encrypted under version `N` remain verifiable/decryptable until retirement (`retirePreviousKeyVersion`), after which version `N` is rejected.

### 7.2 Immediate Revocation, Suspension, Reactivation & Decommissioning
- `ScmeService.subscribeRevocationEvents()` publishes immediate lifecycle notifications whenever a credential or school workload binding is suspended or revoked.
- `F0ScmeSecurityBoundaryManager` subscribes at initialization: on any suspension or revocation event for a school, it **immediately evicts** that school's local lease cache and invokes `onSessionRevocationRequired`.
- `SiratAuthService.revokeAllSchoolSessionsForSecurityBoundaryEvent()` revokes all active rows in `production.user_sessions` and `production.school_refresh_tokens` for the affected `(tenant_id, application_instance_id)` and emits a `sirat.session_revoked` audit record.
- `suspendSchoolSecurityBoundary()` (accepting PRODUCTION PIAM approvals), `reactivateSchoolSecurityBoundary()`, and `decommissionSchoolSecurityBoundary()` (irreversible) execute cleanly without touching any other school tenant.

---

## 8. Forward-Only Database Migrations

No historical migrations were modified (`src/db/migrations/001`–`098` and `src/db/scme-migrations/001`–`003` remain intact).

1. **Central Control Plane (Supabase PostgreSQL):** `src/db/migrations/099_f0_sirat_scme_security_boundary.sql`
   - Creates `control_plane.scme_school_workload_bindings` (tenant-bound workload identity registry with unique `(tenant_id, school_id, application_instance_id, consuming_service, environment)` active constraint).
   - Creates `production.school_f0_scme_commissioning_state` with `ENABLE` + `FORCE ROW LEVEL SECURITY`, immutable `tenant_id` trigger, and explicit `CHECK` constraints prohibiting `curriculum_scme`, `curriculum-scme-pg17`, or SCME DB roles from ever being stored as a school database target.
2. **Dedicated SCME Cloud SQL PostgreSQL 17 (`curriculum_scme`):** `src/db/scme-migrations/004_f0_sirat_workload_bindings_and_policies.sql`
   - Standalone migration with zero Supabase dependencies.
   - Creates `control_plane.scme_school_workload_bindings`, adds `chk_scme_access_policy_tenant_scope_required` enforcing non-null `tenant_id` and non-empty `allowed_purposes` on `TENANT` access policies, and grants least-privilege CRUD to `scme_runtime_user`.
   - Registered in `server/scme/scmeMigrationRunner.ts` (`REQUIRED_STANDALONE_SCME_MIGRATIONS = [1, 2, 3, 4]`).

---

## 9. Security & Lifecycle Validation Summary (Local Test Evidence)

All tests executed locally via `npm run test:migrations:static` and `npx tsx --test` (**90/90 tests passed, 0 failed**):

| Test Suite | Coverage | Result |
| --- | --- | --- |
| `npm run test:migrations:static` | All 99 central migrations (`001`–`099`) static SQL, RLS, and syntax validation | **PASS** |
| `server/scme/f0SiratScmeSecurityBoundary.test.ts` | All 16 mandatory security matrix scenarios (cross-tenant denial, forged assertion, missing/wildcard/ambiguous policy, purpose mismatch, DB boundary prohibition, plaintext suppression, browser proxy block) + all 9 lifecycle scenarios (local login without SCME call, outage lease survival, expired lease fail-closed, overlap rotation + retirement, immediate revocation + session invalidation, suspension/reactivation/decommissioning, idempotent Mode A provisioning + gate block/resume, F1–F15 feature gate block/unblock, HTTP/proxy routes) | **11/11 PASS** |
| `server/scme/scme.test.ts` | Core SCME governance, policy fail-closed, approvals, HTTP routes | **25/25 PASS** |
| `server/scme/scmeCloudSqlMigration.test.ts` | Dedicated SCME Cloud SQL PG17 migrations `001`–`004` + zero Supabase deps | **PASS** |
| `server/scme/scmeDurableOutbox.test.ts` | Durable outbox fail-closed audit/alert persistence | **PASS** |
| `server/scme/scmeStage6Integration.test.ts` | Secret Manager adapter, IAM verification, restart hydration | **PASS** |
| `server/authorization/siratAuthTemplate.test.ts` | F0/SIRAT authentication, MFA, RBAC, tenant isolation | **PASS** |
| `server/provisioning/unifiedSchoolProvisioningLifecycle.test.ts` | Mode A & Mode B end-to-end provisioning & composition lifecycle | **PASS** |

---

## 10. Deployment Readiness & Approval-Gated Cloud Prerequisites

> **Honest Status Notice:** All work completed in this change is strictly **repository-level implementation and local automated validation**. No live Google Cloud Platform resources, Cloud SQL databases, Secret Manager secrets, IAM bindings, or Cloud Run services were created, modified, or deployed.

Before promoting this integration to staging or production, platform operators must obtain formal change/PIAM approval and execute the following cloud-side steps through **Google Cloud Build** (never ad-hoc local execution):

1. **Apply Dedicated SCME Cloud SQL PG17 Migration `004`:** Execute `src/db/scme-migrations/004_f0_sirat_workload_bindings_and_policies.sql` against Cloud SQL instance `curriculum-scme-pg17` (database `curriculum_scme`) using `scme_migrator`.
2. **Apply Central Control Plane Migration `099`:** Execute `src/db/migrations/099_f0_sirat_scme_security_boundary.sql` against the central Supabase PostgreSQL database via the approved migration pipeline.
3. **Provision Workload Assertion Signing Secret in Google Secret Manager:** Store a high-entropy 256-bit `SCME_WORKLOAD_ASSERTION_SECRET` in Secret Manager within `curious-subject-477114-e4`, grant `roles/secretmanager.secretAccessor` exclusively to `backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com`, and mount it to the unified backend Cloud Run service. Never expose it to any frontend or browser build.
4. **Verify Cloud Run Runtime Environment & Readiness:** Deploy via Google Cloud Build (`europe-west1`), confirm `/readiness` and `/verify-iam` pass for `backend-runtime`, and confirm `/api/v1/scme/access/authorize` returns HTTP `403` through the human-admin backend proxy.
5. **Run Controlled Staging Smoke Commissioning:** Commission a non-production staging school instance via Mode A, verify zero SCME calls during steady-state local logins, verify overlap-safe rotation, and verify immediate session revocation upon test binding suspension.
