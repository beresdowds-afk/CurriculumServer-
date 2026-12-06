# CFIPRE F0–F15 Authoritative Canonical Feature Map & Legacy F1–F17 Compatibility Policy

## 1. Single Authoritative Inventory: Mandatory Foundation (F0) + 15 School Features (F1–F15)

The repository enforces ONE authoritative canonical feature architecture (16 total active identities: 1 mandatory foundation `F0` + 15 school-owned reusable features `F1–F15`) defined in `packages/shared-types/src/canonicalSchoolFeatureArchitecture.ts`, materialized in `src/data/canonicalSchoolFeatureCatalog.ts`, and consumed directly by CFIPRE (`packages/shared-types/src/cfipre.ts` and `server/cfipre/canonical15FeatureManifest.ts`). Legacy F15/F16/F17 feature identities (`digital_library`, `boarding_hostel`, `school_transport`) are retired from active canonical provisioning and mapped strictly as F15 child capabilities for backward compatibility.

| Code | Canonical Feature ID | Display Name | Template ID | Mandatory Dependencies | Shared Services | Migrations |
|---|---|---|---|---|---|---|
| **F0** | `school_instance_iam` | School Instance IAM & Authentication (SIRAT) | `sirat-school-auth` | None | `central_iam` (req), `central_messaging` (opt) | 5, 8, 10, 18, 34, 52, 56 |
| **F1** | `school_administration` | School Administration & Academic Structure | `tpl_school_administration` | F0 | `central_custom_domain_whitelabel`, `central_storage` (opt) | 5, 6, 7, 9, 34 |
| **F2** | `student_guardian_management` | Student & Guardian Management | `tpl_student_guardian_management` | F0, F1 | `central_storage`, `central_messaging` (opt) | 5, 9, 34, 48 |
| **F3** | `cf_hr` | Curriculum Flow HR Management Suite (CF-HR) | `curriculum-flow-hr-management` | F0, F1 | `central_storage`, `central_messaging` (opt) | 52, 53 |
| **F4** | `attendance_punctuality` | Attendance & Punctuality | `tpl_attendance_punctuality` | F0, F1, F2 | `central_messaging`, `central_hybrid_edge_sync` (opt) | 27, 28, 29, 30 |
| **F5** | `curriculum_intelligence` | Curriculum Intelligence & Textbook Consumption | `tpl_curriculum_intelligence` | F0, F1 | `central_curriculum`, `central_textbooks` (req), `central_ai_gateway` (opt) | 14, 15, 16, 17, 19, 36, 55 |
| **F6** | `lesson_planning_delivery` | Lesson Planning & Teaching Delivery | `tpl_lesson_planning_delivery` | F0, F1, F5 | `central_curriculum` (req), `central_ai_gateway`, `central_textbooks` (opt) | 25, 49 |
| **F7** | `question_bank_assessment` | Question Bank & AI Assessment Generation | `tpl_question_bank_assessment` | F0, F1, F5 | `central_curriculum`, `central_textbooks`, `central_ai_gateway` (req) | 15, 17, 19, 25, 54 |
| **F8** | `secure_cbt` | Secure Computer-Based Testing (CBT) | `tpl_secure_cbt` | F0, F1, F2, F7 | `central_hybrid_edge_sync`, `central_ai_gateway` (opt) | 35, 54 |
| **F9** | `adaptive_learning_remedial` | Adaptive Learning & Remedial Intervention | `tpl_adaptive_learning_remedial` | F0, F1, F2, F5, F7 | `central_ai_gateway` (req), `central_curriculum` (opt) | 35 |
| **F10** | `academic_records_reporting` | Academic Records, Report Cards & Analytics | `tpl_academic_records_reporting` | F0, F1, F2 | `central_storage`, `central_messaging` (opt) | 5, 50, 51 |
| **F11** | `school_finance` | School Finance, Bursary & Accounting | `tpl_school_finance` | F0, F1, F2 | `central_payment_connectivity`, `central_messaging`, `central_storage` (opt) | 20, 35, 37, 45, 46, 47 |
| **F12** | `parent_guardian_engagement` | Parent & Guardian Engagement Portal | `tpl_parent_guardian_engagement` | F0, F1, F2 | `central_messaging` (opt) | 35 |
| **F13** | `school_communications` | School Communications & Announcements | `tpl_school_communications` | F0, F1 | `central_messaging` (req) | 31, 32, 33 |
| **F14** | `gate_security_pickup` | Gate Security & Authorized Student Pickup | `tpl_gate_security_pickup` | F0, F1, F2 | `central_messaging` (opt) | 11, 12, 13, 35, 38 |
| **F15** | `campus_logistics` | Campus Logistics (Unified Parent Feature) | `tpl_campus_logistics` | F0, F1, F2 | Child-scoped only (see Section 2) | 11, 38 (base) + selected child migrations |

## 2. F15 Campus Logistics Independent Child Capabilities

Selecting `campus_logistics` (F15) or the `logistics_support` suite (`['gate_security_pickup', 'campus_logistics']`) NEVER automatically activates any child capability. Each child capability is disabled by default (`defaultEnabled: false`), independently selectable, independently configurable, independently entitled, and independently readiness-evaluable:

| Child Capability ID | Default Enabled | Operational Status | Required Shared Services | Optional Shared Services | Template ID | Scripts |
|---|---|---|---|---|---|---|
| `digital_library` | `false` | `provisionable` | `central_storage` | `central_textbooks` | `tpl_campus_logistics_digital_library` | `run_migrations`, `provision_central_storage` |
| `boarding_hostel` | `false` | `provisionable` | None | `central_messaging` | `tpl_campus_logistics_boarding_hostel` | `run_migrations` |
| `school_transport` | `false` | `provisionable` | None | `central_messaging`, `central_vehicle_tracking` | `tpl_campus_logistics_school_transport` | `run_migrations` |
| `central_vehicle_tracking_integration` | `false` | `readiness_gated_deferred` | `central_vehicle_tracking` | None | `tpl_campus_logistics_vehicle_tracking` | None (readiness-gated) |

- Requesting `central_vehicle_tracking_integration` fails closed while `central_vehicle_tracking` is `planned_deferred`, without blocking sibling logistics capabilities (`digital_library`, `boarding_hostel`, `school_transport`).
- `central_storage` is required only when `digital_library` is selected; `boarding_hostel` and `school_transport` remain independently provisionable even if `central_storage` is unavailable.

## 3. Historical F1–F17 Legacy Consolidation & Compatibility Policy

Retired identifiers cannot be independently provisioned as active canonical features (`independentProvisioningProhibited: true`). They resolve deterministically with compatibility warnings and preserve exact existing school functionality without activating sibling capabilities:

| Legacy Identifier (Historical) | Canonical Feature ID (Code) | Child Capability ID | Old Template | New Template | Existing School Migration Policy |
|---|---|---|---|---|---|
| `digital_library` (legacy F15) | `campus_logistics` (F15) | `digital_library` | `tpl_digital_library` | `tpl_campus_logistics_digital_library` | Migrates strictly to `campus_logistics` + `['digital_library']` only |
| `boarding_hostel` (legacy F16) | `campus_logistics` (F15) | `boarding_hostel` | `tpl_boarding_hostel` | `tpl_campus_logistics_boarding_hostel` | Migrates strictly to `campus_logistics` + `['boarding_hostel']` only |
| `school_transport` (legacy F17) | `campus_logistics` (F15) | `school_transport` | `tpl_school_transport` | `tpl_campus_logistics_school_transport` | Migrates strictly to `campus_logistics` + `['school_transport']` only |
| `feat_logistics_elibrary` | `campus_logistics` (F15) | `digital_library` | `tpl_digital_library` | `tpl_campus_logistics_digital_library` | Maps strictly to `campus_logistics` + `['digital_library']` |
| `feat_logistics_boarding_house` | `campus_logistics` (F15) | `boarding_hostel` | `tpl_boarding_hostel` | `tpl_campus_logistics_boarding_hostel` | Maps strictly to `campus_logistics` + `['boarding_hostel']` |
| `feat_logistics_transportation` | `campus_logistics` (F15) | `school_transport` | `tpl_school_transport` | `tpl_campus_logistics_school_transport` | Maps strictly to `campus_logistics` + `['school_transport']` |
| `feat_gps_telemetry` | `campus_logistics` (F15) | `central_vehicle_tracking_integration` | `tpl_gps_telemetry` | `tpl_campus_logistics_vehicle_tracking` | Maps strictly to `campus_logistics` + `['central_vehicle_tracking_integration']` (readiness-gated) |
