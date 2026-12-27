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
