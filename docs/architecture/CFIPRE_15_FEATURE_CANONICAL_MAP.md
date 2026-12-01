# CFIPRE 15-Feature Canonical Map & F1–F17 Refactoring Manifest

## 1. Mandatory Foundation + 15-Feature Curriculum Flow Business Inventory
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
| **F15** | `campus_logistics` | Campus Logistics (Unified Domain) | `tpl_campus_logistics` | F0, F1, F2 | `central_storage`, `central_messaging`, `central_vehicle_tracking` (opt/gated) | 11, 12, 13, 26, 38 |

## 2. F15 Campus Logistics Independent Sub-Capabilities & F15–F17 Consolidation
| Old ID (Code) | New Canonical ID (Code) | Child Capability ID | Old Template | New Template | Compatibility Policy | Deprecation | Existing Instance Policy |
|---|---|---|---|---|---|---|---|
| `digital_library` (F15) | `campus_logistics` (F15) | `digital_library` | `tpl_digital_library` | `tpl_campus_logistics_digital_library` | Parent feature + independent child capability | `v2.0.0` | Auto-enables `campus_logistics` with `digital_library` only |
| `boarding_hostel` (F16) | `campus_logistics` (F15) | `boarding_hostel` | `tpl_boarding_hostel` | `tpl_campus_logistics_boarding_hostel` | Parent feature + independent child capability | `v2.0.0` | Auto-enables `campus_logistics` with `boarding_hostel` only |
| `school_transport` (F17) | `campus_logistics` (F15) | `school_transport` | `tpl_school_transport` | `tpl_campus_logistics_school_transport` | Parent feature + independent child capability | `v2.0.0` | Auto-enables `campus_logistics` with `school_transport` only |
| `feat_gps_telemetry` | `campus_logistics` (F15) | `central_vehicle_tracking_integration` | — | `tpl_campus_logistics_vehicle_tracking` | Readiness-gated until `central_vehicle_tracking` exits `planned_deferred` | `v2.0.0` | Disabled by default; blocks if requested while deferred |
