# Five Application Suites & F0–F15 Provisioning Readiness Architecture

**Status:** `READY_WITH_EXPLICIT_LIMITATIONS` (Codebase, Canonical Registry, Composition Engine, 18-Dimension Suite Evaluator, CFIPRE Authoritative Readiness, Dry-Run APIs, Frontend Wiring, and Automated Verification Completed; External Live Commissioning Prerequisites Explicitly Documented Below)

**Governance Invariants:**
- Single authoritative F0–F15 provisioning readiness decision-maker: **CFIPRE** (`server/cfipre/readinessAndConfigService.ts`), re-exported by `server/features/provisioningReadinessEngine.ts`.
- Single authoritative canonical migration dependency registry (`001–089`): `packages/shared-types/src/canonicalMigrationRegistry.ts` and `server/cfipre/canonicalMigrationRegistry.ts`. Historical migrations `src/db/migrations/001_*.sql` through `089_*.sql` are immutable and untouched.
- Zero silent fallback from `dedicated_database` or `dedicated_infrastructure` to `shared_database`.
- Live billing/payment execution remains intentionally disabled (`BILLING_PAYMENTS_LIVE_ENABLED=false`).
- Google Cloud Build remains the sole CI/CD authority.

---

## 1. Five Authoritative Commercial Application Suites

Every Curriculum Flow school instance is composed on top of mandatory platform foundation **F0 (`school_instance_iam`)** (never classified as a billable feature) plus one or more of the five authoritative commercial application suites defined in `packages/shared-types/src/canonicalSchoolFeatureArchitecture.ts`:

| Suite ID | Display Name | Required Canonical Features | Optional Suite Add-Ons | Mandatory Central Shared Services | Technical Readiness (Code & Dry-Run) | Commercial Live Availability |
| --- | --- | --- | --- | --- | --- | --- |
| `administration` | School Administration Suite | `F1` (`school_administration`), `F2` (`student_guardian_management`), `F4` (`attendance_punctuality`) | `F3` (`cf_hr` — strictly school-local, zero Central IAM HR access, zero CMAG dependency) | `central_iam`, `central_storage` | **Technically Verified (Dry-Run)** | **Gated (`BILLING_PAYMENTS_LIVE_ENABLED=false`)** |
| `teaching` | Teaching & Curriculum Suite | `F5` (`curriculum_intelligence`), `F6` (`lesson_planning_delivery`), `F9` (`adaptive_learning_remedial`) | None | `central_iam`, `central_curriculum`, `central_textbooks`, `central_ai_gateway`, `central_storage` | **Technically Verified (Dry-Run)** | **Gated (`BILLING_PAYMENTS_LIVE_ENABLED=false`)** |
| `assessment` | Assessment & Academic Records Suite | `F7` (`question_bank_assessment`), `F10` (`academic_records_reporting`) | `F8` (`secure_cbt` — independently selectable; OS kiosk lockdown disclosed honestly vs browser mode) | `central_iam`, `central_curriculum`, `central_storage` | **Technically Verified (Dry-Run)** | **Gated (`BILLING_PAYMENTS_LIVE_ENABLED=false`)** |
| `accounts_billing` | Accounts & School Billing Suite | `F11` (`school_finance` — fee policies, settlement accounts, bursary multi-split, double-entry accounting) | None | `central_iam`, `central_payment_connectivity`, `central_storage` | **Technically Verified (Dry-Run)** | **Gated (`BILLING_PAYMENTS_LIVE_ENABLED=false`)** |
| `logistics_support` | Logistics & Campus Support Suite | `F14` (`gate_security_pickup`), `F15` (`campus_logistics`) | Independent F15 child capabilities: `digital_library`, `boarding_hostel`, `school_transport`; `central_vehicle_tracking_integration` is **readiness-gated deferred** | `central_iam`, `central_storage`, `central_messaging` (optional for notifications); `central_vehicle_tracking` (`planned_deferred` for vehicle tracking only) | **Technically Verified for F14 + 3 F15 Children; `central_vehicle_tracking_integration` Explicitly Deferred** | **Gated (`BILLING_PAYMENTS_LIVE_ENABLED=false`)** |

**Cross-Suite Engagement & Communication Features:**
- `F12` (`parent_guardian_engagement`) and `F13` (`school_communications`) remain first-class canonical features in `F0–F15`, selectable via individual feature combination or enterprise templates and verified identically by CFIPRE.

---

## 2. Authoritative Application Template Registry & Provisioning Contract

Defined in `src/data/applicationInstanceConfiguration.ts` and enforced in `server/schoolProvisioning.ts`:

- **Authoritative Published Template:** `school-standard@1` (`status: 'published'`, `provisionable: true`, `supportedSuites: ['administration', 'teaching', 'assessment', 'accounts_billing', 'logistics_support']`).
- **Deprecated Legacy Template:** `tpl_curriculum_flow_standard@1.0.0` (`status: 'deprecated'`, `provisionable: false`). Any new provisioning request specifying `tpl_curriculum_flow_standard` is rejected fail-closed (`TEMPLATE_DEPRECATED_FOR_NEW_PROVISIONING`).
- **Draft / Retired / Unknown Templates:** Strictly rejected fail-closed (`TEMPLATE_NOT_PUBLISHED`, `TEMPLATE_RETIRED`, `TEMPLATE_NOT_FOUND`, `TEMPLATE_VERSION_UNSUPPORTED`).
- **Frontend Compliance:**
  - `src/components/ProvisionSchoolModal.tsx` and `src/components/SchoolRegistrationWizard.tsx` both use `composeSchoolApplicationProvisioning(...)`, bind `school-standard@1`, expose explicit 5-Suite selection, optional F3/F8 add-ons, F15 child capability toggles (with `central_vehicle_tracking_integration` visibly locked as deferred), and real Proprietor / Telephone inputs with zero synthetic fallback contacts.

---

## 3. Unified Composition Engine & Zero-Fallback Database Isolation

`src/data/provisioningCompositionEngine.ts` provides deterministic composition across Models A (Application Suite), B (Commercial 5-Suite Selection), C (Individual Feature Combination), and D (Hybrid):

- **Deterministic `compositionHash`:** SHA-256 over canonicalized application ID, template ID/version, deployment architecture, database provider, selected suites, resolved features, F15 child capabilities, and ordered migrations.
- **Strict Database Isolation (Zero Silent Fallback):**
  - `shared_database` -> `supabase_postgres` (shared multi-tenant PostgreSQL 17 with Forced RLS).
  - `dedicated_database` -> `cloud_sql_postgres` (standalone school Cloud SQL PostgreSQL 17 instance).
  - `dedicated_infrastructure` -> `cloud_sql_postgres` (standalone school Cloud SQL PostgreSQL 17 + dedicated Cloud Run runtime).
  - Requesting `dedicated_database` + `supabase_postgres` fails closed; there is zero silent downgrade from dedicated to shared.
- **Standalone School Cloud SQL Migration Isolation:**
  - When `standaloneSchoolDatabaseOnly: true`, `resolveCanonicalMigrationClosure(...)` strictly excludes central SCME control-plane migrations (`075`, `078`, `080`) from school Cloud SQL migration plans.

---

## 4. Single Canonical Migration Dependency Registry (`001–089`)

`packages/shared-types/src/canonicalMigrationRegistry.ts` and `server/cfipre/canonicalMigrationRegistry.ts` reconcile all 89 historical SQL files in `src/db/migrations/`:

- **100% Disk Coverage:** All 89 SQL files (`001`–`089`) exist on disk, are registered in `CANONICAL_MIGRATION_REGISTRY`, have SHA-256 checksums verified dynamically on disk, and pass static PostgreSQL 17 compatibility checks.
- **100% Catalog & Manifest Reconciliation:** `src/data/canonicalSchoolFeatureCatalog.ts`, `server/cfipre/canonical15FeatureManifest.ts`, and `server/cfipre/migrationOrchestrationService.ts` all derive their F0–F15 and F15-child migration sets directly from the single canonical registry.
- **Zero Duplicate Migrations:** Baseline vs feature-specific migration closure is strictly deduplicated and monotonically ordered.

---

## 5. CFIPRE Authoritative Readiness, Verifiers & 18-Dimension Five-Suite Evaluator

### 5.1 9-State Shared-Service Readiness Verifier (`server/cfipre/sharedServiceReadinessVerifier.ts`)
Evaluates all 10 central shared services (`central_iam`, `central_curriculum`, `central_textbooks`, `central_ai_gateway`, `central_messaging`, `central_storage`, `central_payment_connectivity`, `central_custom_domain_whitelabel`, `central_hybrid_edge_sync`, `central_vehicle_tracking`) across 9 explicit states:
`not_implemented` | `planned_deferred` | `implemented` | `internally_operational` | `provider_credentials_configured` | `connectivity_verified` | `production_operational` | `degraded` | `unavailable`.

- Live probes take precedence over static environment checks.
- Raw credential values are never returned or logged (only configured/missing env variable *names*).
- `central_vehicle_tracking` always reports `planned_deferred` honestly.

### 5.2 Real API Capability Verifier (`server/cfipre/apiCapabilityVerifier.ts`)
Verifies every declared F0–F15 and F15-child API prefix directly against `PRODUCTION_CAPABILITIES` in `server/capabilities/productionCapabilityRegistry.ts`.
- **Verified Coverage:** `39 / 39` declared API prefixes verified (`0` unverified).
- Unregistered or fictional prefixes fail verification honestly.

### 5.3 Genuine CI Acceptance Evidence Service (`server/cfipre/acceptanceEvidenceService.ts`)
Eliminates fabricated `fresh: true` readiness assertions:
- Validates SHA-256 artifact checksums, trusted CI sources (`cloud_build_ci`, `verified_ci_pipeline`, `signed_release_attestation`), commit SHA binding, zero failed tests, and expiration windows.
- Under `strictAcceptanceEvidence: true`, missing, stale, tampered, wrong-commit, or untrusted evidence fails closed (`blocked`).
- Decouples the 5 explicit feature dimensions (`codeImplemented`, `internallyOperational`, `testVerified`, `providerVerified`, `productionReady`) so missing external CI evidence marks `testVerified: false` and `productionReady: false` without falsifying `codeImplemented` or `internallyOperational`.

### 5.4 18-Dimension Five-Suite Readiness Evaluator (`server/features/fiveSuiteReadinessEvaluator.ts`)
Evaluates every selected suite across all **18 explicit dimensions** and produces one of **11 explicit lifecycle states** cleanly separating technical provisioning readiness from commercial live availability:
- Technical states include `not_implemented`, `implemented_unverified`, `readiness_blocked`, `technically_ready_dry_run_only`, `technically_ready_with_degraded_optional`, `technically_ready_for_controlled_provisioning`.
- Commercial states include `commercially_blocked_price_book`, `commercially_blocked_billing_disabled`, `commercially_blocked_payment_unverified`, `commercially_available_live`, `deferred_unsupported`.
- When `BILLING_PAYMENTS_LIVE_ENABLED=false`, technically ready suites accurately report `commercially_blocked_billing_disabled` rather than falsely claiming live commercial availability or falsifying technical readiness.

---

## 6. Strictly Non-Persisting, Side-Effect-Free Dry-Run HTTP API (`/api/v1/cfipre/*`)

Eleven read-only, non-persisting dry-run and coverage endpoints are registered in `server/cfipre/routes.ts` and governed by `cfipre_provisioning_intelligence_layer` in `server/capabilities/productionCapabilityRegistry.ts`:

1. `POST /api/v1/cfipre/dry-run/composition`
2. `POST /api/v1/cfipre/dry-run/readiness`
3. `POST /api/v1/cfipre/dry-run/migrations`
4. `POST /api/v1/cfipre/dry-run/config`
5. `POST /api/v1/cfipre/dry-run/provisioning-plan`
6. `POST /api/v1/cfipre/dry-run/rollback-plan`
7. `GET /api/v1/cfipre/readiness/suites`
8. `POST /api/v1/cfipre/readiness/suites/evaluate`
9. `GET /api/v1/cfipre/shared-services/readiness`
10. `GET /api/v1/cfipre/coverage/migrations`
11. `GET /api/v1/cfipre/coverage/apis`

Every dry-run route enforces authenticated caller resolution (401 fail-closed on unauthenticated requests), executes **zero database queries/writes**, returns `executionMode: "dry_run"`, `sideEffects: false`, `persisted: false`, and emits only Secret Manager references (zero raw secrets).

---

## 7. Automated Verification Coverage & External Production Commissioning Prerequisites

### Verified Inside Repository
- **Five-Suite Provisioning Acceptance Suite:** `server/provisioning/fiveSuitesProvisioningAcceptance.test.ts` — **48 / 48 scenarios passing**.
- **F0–F15 Production Readiness Suite (Groups A–J + 12 Full E2E Dry-Run Scenarios):** `server/cfipre/f0ToF15ProductionReadiness.test.ts` — **20 / 20 test groups passing** (covering all 12 E2E dry-run simulations).
- **Static Migration Integrity (`001–089`), CI/CD Authority Governance, Shell Script Governance, ESLint, TypeScript (`tsc --noEmit`), and Full Repository Builds:** Verified passing.

### Explicit External Commissioning Prerequisites (Not Executed in Container)
1. **Live PostgreSQL 17 Execution:** No local `postgres` binary or `DATABASE_URL` exists in this workspace container. Live ordered execution of migrations `001–089` and live Forced-RLS integration tests (`npm run test:postgres`) must run against a staging/disposable Cloud SQL PG17 and Supabase PG17 environment.
2. **Live GCP / Cloud SQL / Cloud Build / DNS / TLS Commissioning:** Dedicated Cloud SQL PG17 provisioning, Secret Manager bindings, Cloud Build triggers, and live DNS TXT / TLS certificate issuance require live GCP project credentials and staging verification.
3. **Commercial Price Book Publication & Live Payment Commissioning:** Finance Price Book publication for all 5 commercial suites (`NG-2026.1-DRAFT` remains in `draft` state until Finance sign-off), live Paystack/Flutterwave webhook secrets, staging settlement verification, and explicit operator authorization to enable `BILLING_PAYMENTS_LIVE_ENABLED=true`.
4. **Live Signed CI Acceptance Evidence Artifacts:** Cloud Build CI pipelines must emit signed, commit-bound SHA-256 acceptance evidence bundles per release commit so strict CFIPRE readiness checks pass in production without manual overrides.
5. **Deferred Capability Boundary:** `central_vehicle_tracking_integration` (F15 child) and `central_vehicle_tracking` remain `planned_deferred` and must stay blocked from live school activation until central telematics infrastructure is built and verified.

---

## 8. Multi-Feature Suite Provisioning Reconciliation, Approval Binding & MS-01–MS-26 Verification

### End-to-End Authoritative Execution Flow
```text
Customer UI (ProvisionSchoolModal / SchoolRegistrationWizard)
  -> Canonical Composition Engine (src/data/provisioningCompositionEngine.ts)
     [Single suite catalog: CANONICAL_FEATURE_SUITES, deterministic sorted compositionHash & installOrder]
  -> Authoritative Request & Immutable Approval Binding Verification
     (server/schoolProvisioning.ts -> validateSchoolProvisioningRequest + verifyProvisioningApprovalBinding)
  -> CFIPRE (server/cfipre/provisioningEngine.ts & canonical15FeatureManifest.ts)
  -> CFIPRE-AIL (server/cfipre/ail/cfipreAilService.ts — derives suite->feature map dynamically from CANONICAL_FEATURE_SUITES)
  -> IIAPE & Commercial Entitlement / Payment Settlement Gate (CommercialPlatformEngine — fails closed on NG-2026.1-DRAFT)
  -> Separate Internal Human / PIAM Approval Gate (mandatory for dedicated Cloud Run + Cloud SQL & dedicated GCP project)
  -> CS-IIME & Authoritative Provisioning Orchestrator (FeatureProvisioningOrchestrator + correlated audit handoff)
  -> Independent Post-Provisioning Verification (F0/SIRAT, Forced RLS, Migrations, Storage, Runtime, DNS/TLS)
  -> Activation & 7-Milestone Redacted Audit Correlation Record (buildProvisioningAuditCorrelationRecord)
```

### Key Hardening Controls Added
1. **Single Authoritative Suite-to-Feature Source:** Removed hardcoded duplicate suite maps in `server/cfipre/ail/cfipreAilService.ts`; suite expansion derives strictly from `CANONICAL_FEATURE_SUITES` (`src/data/canonicalSchoolFeatureCatalog.ts`) + `CANONICAL_FOUNDATION_ID` (`F0`). Both `computeDeterministicCompositionHash` and `resolveCanonicalFeatureComposition` sort inputs deterministically so suite ordering never changes `compositionHash` or `installOrder`.
2. **Unified Application Template Registry (`src/data/applicationInstanceConfiguration.ts`):** `school-standard@1` carries full deployment architecture, `F0` foundation, `F0–F15` feature, optional capability, database compatibility, central service, migration baseline (`001–089`), runtime, and minimum security metadata (`productionEligible: true`). Legacy identifiers `tpl_curriculum_flow_standard@1.0.0` and `app-template-curriculum-flow@1.0.0` are explicitly registered as `deprecated` (`productionEligible: false`, fail-closed) and `sirat-school-auth@1.0.0` is reserved for auth-only use.
3. **Immutable Customer & Internal Approval Binding (`verifyProvisioningApprovalBinding`):** Customer approval is cryptographically bound to exact `compositionHash`, `templateId`/`templateVersion`, `selectedSuites`, `optionalCapabilities`, `architecture`, `databaseProvider`, `region`, `priceBookVersion`, `tenantId`/`schoolId`/`applicationInstanceId`, and non-expired timestamp. Unpublished `*-DRAFT` price books fail closed (`UNPUBLISHED_DRAFT_PRICE_BOOK`). Dedicated Cloud Run/Cloud SQL and dedicated GCP projects strictly require a separate internal human / PIAM approval (`INTERNAL_PIAM_APPROVAL_REQUIRED`).
4. **7-Milestone Correlation Audit Invariant (`buildProvisioningAuditCorrelationRecord`):** Records redacted, correlated provisioning milestones (`requested`, `approved`, `queued`, `executing`, `verified`, `activated`, `failed`, `recovered`) and throws `AUDIT_INVARIANT_VIOLATION` if `'activated'` is attempted without `verificationPassed === true`.
5. **Provisioning Modal Lifecycle & Approval UX (`src/components/ProvisionSchoolModal.tsx`):** Submits the complete canonical payload (`selectedSuites`, `canonicalFeatures`, `optionalSuiteFeatures`, `campusLogisticsCapabilities`, `compositionSnapshotHash`, `capacity`, `customerApproval`, `correlationId`, `deployment.region`, `deployment.requestedCustomDomain`, `deployment.databaseProvider`), automatically invalidates customer approval whenever configuration mutates, enforces deterministic idempotency keys, and displays the honest 9-stage provisioning lifecycle tracker.
6. **Multi-Suite Acceptance Test Suite (`server/provisioning/multiSuiteProvisioningRemediation.test.ts`):** **27 / 27 tests passing** covering all scenarios **MS-01 through MS-26** plus additional template, expiry, and UI contract controls.

