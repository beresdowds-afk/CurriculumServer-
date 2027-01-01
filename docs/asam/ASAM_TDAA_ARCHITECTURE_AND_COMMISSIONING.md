# Automated Staff Attendance Management (ASAM) & Twin-Device Attendance Assurance (TDAA)

## 1. Phase 1 — Repository & Architecture Assessment Summary

An inspection of the existing **Curriculum Server** and **Curriculum Flow** codebase established the following baseline:

- **Existing Attendance Infrastructure (Preserved, Not Duplicated):**
  - Migrations `031_attendance_device_ingestion.sql` and `039_attendance_complete_infrastructure.sql` already provision the PostgreSQL `attendance` schema (`attendance.devices`, `attendance.credentials`, `attendance.device_events`, `attendance.records`, `attendance.adjustments`, `attendance.school_capabilities`, `attendance.installation_locations`, `attendance.provisioning_audit_events`).
  - `server/attendance/deviceManagementService.ts` and `server/attendance/deviceIngestionService.ts` handle biometric hardware terminal allocation, HMAC nonce replay protection, and immutable hardware event ingestion.
- **Product & Tenancy Boundary Enforcement:**
  - ASAM + TDAA is strictly a **School Administration Suite** capability integrated into authorized Curriculum Flow school instances (`apps/curriculum-flow/src/App.tsx` and `src/components/TeacherDashboardTab.tsx`).
  - ASAM is **explicitly excluded** from the independently subscribed standalone **Teacher’s Suite** (`src/components/TeachersSuiteWorkspace.tsx`, `apps/teachers-suite/`), and the backend enforces `403 PRODUCT_BOUNDARY_VIOLATION` if any request originates from `teachers_suite_standalone`.
- **Identified Gaps Remediated in This Delivery:**
  1. Multi-campus irregular polygon geofencing with GPS accuracy gating and boundary uncertainty buffering (`server/asam/geofenceEngine.ts`).
  2. Twin-Device Identity Architecture linking each teacher's assigned School Workstation Tablet (Device A) and Personal Mobile Phone (Device B) with strict 1:1 enforcement, controlled replacement history, and immediate revocation (`server/asam/asamAttendanceService.ts`).
  3. Event-based geofence ingestion (`GEO_ENTRY`, `GEO_EXIT`, `GEO_REENTRY`, `LOCATION_UNAVAILABLE`, `LOCATION_PERMISSION_REVOKED`, `LOCATION_INTEGRITY_WARNING`, `WORKSTATION_GEOFENCE_BREACH`), HMAC payload signing, replay idempotency, and offline reconciliation queues.
  4. Configurable verification modes (`standard`, `enhanced`, `conditional`) with optional fingerprint biometric corroboration accepting protected template digests only (never raw images).
  5. Complete Exeat approval/reconciliation workflow, non-accusatory anomaly/fraud-risk review queue, teacher exception dispute workflow, and immutable administrative record corrections.

---

## 2. Database Schema Extension & Rollback

- **Forward Migration:** `src/db/migrations/102_asam_tdaa_staff_attendance.sql`
  - Extends the existing `attendance` schema with 17 school-owned `attendance.asam_*` tables.
  - Enforces `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` on all 17 tables bound to `production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id()`.
  - Enforces database-level immutability triggers (`attendance.asam_reject_immutable_mutation()`) on `attendance.asam_location_events`, `attendance.asam_record_corrections`, and `attendance.asam_audit_logs`.
  - Enforces `CHECK (allow_automatic_disciplinary_deduction = FALSE)` in `attendance.asam_policy_configurations`.
- **Rollback Script:** `src/db/migrations/rollback/102_asam_tdaa_staff_attendance.down.sql`
  - Safely drops ASAM triggers, function, and `attendance.asam_*` tables in reverse dependency order without altering pre-existing biometric tables (`031`/`039`).

---

## 3. Native Companion & MDM Architecture (Honest Platform Boundaries)

A browser PWA cannot guarantee OS-level background geofencing when suspended or immediate hardware locking of a removed school tablet. Production deployment therefore pairs the server-side ASAM API (`/api/v1/asam/events/*` and `/api/v1/asam/workstation/*`) with lightweight native device layers:

| Device Role | Android Implementation | iOS / iPadOS Implementation | Server Contract |
|---|---|---|---|
| **Device B (Personal Mobile Phone)** | Android `GeofencingClient` + `WorkManager` signed retry queue; `Play Integrity` attestation & `Location.isMock()` check | CoreLocation `CLMonitor` / `CLLocationManager` region monitoring + `BGAppRefreshTask`; `App Attest` | `POST /api/v1/asam/events/location` & `/offline-sync` (HMAC-SHA256 signed event-only payloads; zero continuous GPS trails) |
| **Device A (School Workstation Tablet)** | Android Enterprise Dedicated/Managed Device (MDM) with Kiosk lock & periodic perimeter verification | Apple Business Manager / Automated Device Enrollment (MDM) with Managed App Lock | `POST /api/v1/asam/workstation/activate`, `/:sessionId/perimeter-check`, `/:sessionId/close` |

---

## 4. Data Protection & Privacy Impact Summary (NDPA 2023)

1. **Purpose Limitation & Data Minimization:** Only discrete boundary transition events (`GEO_ENTRY`, `GEO_EXIT`, `GEO_REENTRY`), verification outcomes, and workstation session timestamps are persisted. Continuous background GPS tracking trails are strictly prohibited.
2. **Biometric Protection:** Fingerprint hardware is optional (`standard` mode default). When `enhanced` or `conditional` mode is enabled, terminals submit only protected hexadecimal template digest hashes; raw fingerprint images are rejected with HTTP `400 RAW_BIOMETRIC_IMAGE_PROHIBITED`.
3. **Fairness & Human-in-the-Loop Governance:**
   - Missing GPS or revoked permissions NEVER infer `ABSENT` (recorded as `LOCATION_UNAVAILABLE`).
   - Unclosed end-of-day sessions NEVER fabricate a sign-out timestamp (recorded as `INCOMPLETE_WORKSTATION_CLOSURE`).
   - All anomaly signals use strictly non-accusatory phrasing for human review; automated salary deductions or disciplinary penalties are disabled at both schema and application layers.
   - Teachers can dispute any exception directly from their attendance panel, and administrators apply audited, immutable corrections preserving original evidence.

---

## 5. Acceptance Verification Coverage (All 24 Part 15 Scenarios)

Executed via `npm run test:asam` (`server/asam/asamAttendance.test.ts`):

- **Scenarios 1–3:** Standard TDAA `ON_TIME`, `EARLY_ARRIVAL`, and `LATE_ARRIVAL` automatic verification on workstation activation (no manual check-in button).
- **Scenarios 4–5:** Phone-only arrival (`MISSING_WORKSTATION_ACTIVATION`) and workstation-only activation (`WORKSTATION_ACTIVATED` / `PENDING_VERIFICATION`).
- **Scenarios 6–8:** Formal end-of-day closure, `INCOMPLETE_WORKSTATION_CLOSURE` (no fabricated sign-out), and `EARLY_DEPARTURE`.
- **Scenarios 9–11:** Approved Exeat reconciliation (`AUTHORISED_OFF_SITE`, timely return, late return `LATE_EXEAT_RETURN`), and unauthorised mid-day exit (`UNAUTHORISED_DEPARTURE` without auto-terminating active workstation session).
- **Scenarios 12–15:** Confirmed `WORKSTATION_GEOFENCE_BREACH` lockout & admin restoration, noisy GPS rejection (no false breach), boundary uncertainty buffer tolerance, and multi-campus irregular polygon support.
- **Scenarios 16–19:** `LOCATION_UNAVAILABLE` never infers `ABSENT`, `APPROVED_LEAVE`, offline queue reconciliation (`eventOccurredAt` vs `serverReceivedAt`), HMAC signature validation, and duplicate replay idempotency.
- **Scenarios 20–24:** Controlled device replacement & immediate revocation, blocked cross-teacher workstation login, optional biometric modes (`standard`/`enhanced`/`conditional` + raw-image block), spoofing & physical-presence discrepancy review, teacher disputes, immutable corrections, cross-school isolation, standalone Teacher's Suite block (`403`), commissioning gate, and live HTTP router verification.

---

## 6. Phase 10 — Controlled Commissioning & Human Approval Prerequisites

Live production Cloud SQL migrations, GCP infrastructure changes, and school-wide production activation remain **gated behind explicit human executive approval**:

1. Apply Migration `102_asam_tdaa_staff_attendance.sql` in staging and verify RLS enforcement against two isolated school tenants.
2. Map and field-walk each campus polygon geofence (`geofence_polygon_verified`).
3. Configure school schedules, GPS accuracy/buffer tolerances, and verification mode (`policy_and_mode_configured`).
4. Register and pair pilot staff workstation tablets and mobile phones (`pilot_devices_paired`).
5. Publish the NDPA 2023 staff privacy notice and dispute policy (`privacy_notice_published`).
6. Complete School Admin and Teacher pilot walkthrough (`admin_and_teacher_training_completed`).
7. Record explicit executive sign-off via `human_production_activation_approved` to transition the school instance from Pilot Mode to Production Active.

---

## 7. School-Instance Provisioning Integration Remediation

ASAM/TDAA is canonically integrated into Curriculum Server's school-instance provisioning lifecycle without duplicating or replacing the authoritative ASAM domain services (`AsamAttendanceService`, `AsamOnboardingService`, `DurableAsamAttendanceEngine`, `PostgresAsamDurableRepository`).

### 7.1 Canonical Ownership & Feature Composition (CF-HR / F3)

- **Canonical Owner:** `cf_hr` (F3 — Curriculum Flow Human Resource Management Suite) owns school-local staff attendance and punctuality, including ASAM/TDAA twin-device attendance assurance and QR workstation commissioning.
- **Strict Separation from F4 (`attendance_punctuality`):** F4 owns student attendance only. Selecting F4 without `cf_hr` never includes ASAM migrations (`102`, `104`, `108`, `114`) and never activates ASAM.
- **Zero Central Staff Pool:** All ASAM operational state (`attendance.asam_*` and `production.asam_*`) is strictly school-local and isolated per `(tenant_id, school_instance_id)` via Forced RLS.
- **Optional Biometric/RFID Hardware:** `staff_biometric_timekeeping_routing` and Enhanced/Conditional fingerprint corroboration are disabled by default (`defaultEnabled: false`, `requiredForCoreProvisioning: false`, `requiredForLiveActivation: false`). Core ASAM/TDAA readiness never requires biometric or RFID hardware.

### 7.2 Canonical Migration Closure & Standalone School Database Compatibility

Historical migrations `102`, `104`, and `108` remain immutable. Responsibility boundaries across database topologies are enforced cleanly through additive Migration `114`:

| Migration | Scope & Target | Standalone Safe | Contents |
|---|---|---|---|
| `102_asam_tdaa_staff_attendance.sql` | School-local (`both_control_plane_and_school_db`) | `true` | 17 `attendance.asam_*` tables, immutability triggers, Forced RLS |
| `104_remediation_asam_outbox_trcn_and_teacher_school_association.sql` | Control-plane governance (`control_plane_central_db`) | `false` | Control-plane `control_plane.teacher_school_employment_associations` (FK to `control_plane.csuid_identities` in `100`) and `control_plane.trcn_verification_evidence`, plus shared-DB `production.asam_*` tables |
| `108_asam_tdaa_device_onboarding_qr_commissioning_and_reconciliation.sql` | School-local (`both_control_plane_and_school_db`) | `true` | School-local onboarding, OTP refs, location consents, QR commissioning, device reassignment (`dependsOnVersions: [5, 79, 92, 102]`, zero dependency on `104`) |
| `114_asam_standalone_school_durable_persistence.sql` | School-local (`both_control_plane_and_school_db`) | `true` | Idempotent (`IF NOT EXISTS`) creation of the 3 school-local durable tables (`production.asam_durable_state_snapshots`, `production.asam_device_nonces`, `production.asam_attendance_outbox_events`) with Forced RLS and `REVOKE ALL FROM PUBLIC`, zero `control_plane.*` references |

- **Shared Supabase DB (`shared_database`):** Selecting `cf_hr` resolves `102`, `104`, `108`, and `114` (with `114` executing safely as an idempotent no-op after `104`).
- **Standalone Cloud SQL School DB (`dedicated_database` / `dedicated_infrastructure`):** Selecting `cf_hr` resolves `102`, `108`, and `114`, cleanly excludes control-plane-only `104` (and `100`), and verifies `brokenStandaloneDependencies.length === 0`.

### 7.3 Production Backend Runtime & Durable Persistence Hardening

- **Single Production Mount:** `server.ts` mounts `createAsamRouter(asamRuntime)` once at `/api/v1` backed by the production PostgreSQL pool (`PostgresAsamDurableRepository`).
- **Fail-Closed Durability:** In production (`NODE_ENV === 'production'`), if PostgreSQL is unavailable, `createAsamRuntime` binds `UnavailableAsamPersistenceStore` instead of silently falling back to `TransactionalTestAsamStore`, failing closed with HTTP `503 ASAM_DURABLE_PERSISTENCE_UNAVAILABLE`.
- **Zero Demo Seeding in Production:** `seedDemoAsamSchool` is strictly disabled whenever `productionMode === true` or a real PostgreSQL pool is attached.
- **Verified Tenant Auth Enforcement:** Production mode enforces `createVerifiedBearerAsamActorResolver(ServerTenantTokenService.verifyTenantToken)` on all `/api/v1/asam/*` endpoints, binding `tenantId`, `schoolInstanceId`, `actorId`, and `actorRole` from the cryptographically verified Bearer token and rejecting spoofed `x-tenant-id` / `x-school-instance-id` headers (`403 ASAM_TENANT_SPOOFING_REJECTED`).
- **Transactional Outbox & Graceful Shutdown:** `PostgresAttendanceOutboxRepository` (`FOR UPDATE SKIP LOCKED`) and `ManagedAttendanceOutboxWorker` integrate with topic `curriculum-attendance-events`, and `server.ts` drains `asamRuntime.shutdown()` during `SIGTERM`/`SIGINT` before closing the PostgreSQL pool.
- **Secret-Free Diagnostics:** `GET /api/v1/asam/persistence-status` and `GET /api/v1/asam/readiness` expose persistence, auth enforcement, outbox status, and commissioning stage without leaking secrets or credentials.

### 7.4 Deterministic 9-Dimension ASAM/TDAA Readiness Contract

`server/asam/asamProvisioningReadiness.ts` evaluates every school instance across 9 explicit dimensions:
1. `feature_selection`
2. `feature_entitlement`
3. `migration_closure`
4. `database_installation`
5. `production_runtime_registration`
6. `durable_persistence`
7. `school_isolation`
8. `commissioning`
9. `production_activation`

Lifecycle states strictly distinguish **`provisioned`** (schema + runtime + PostgreSQL + isolation verified) from **`commissioning_incomplete`**, **`commissioned`** (geofences + policy + checklist + zero demo data), and **`operational`** (all 9 dimensions passing after explicit production activation). Manifest presence alone never marks ASAM operational.

