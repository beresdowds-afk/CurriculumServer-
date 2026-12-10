# CFIPRE Engine Integration Matrix

## 1. Application-to-Feature & Owning Engine Matrix
| Application ID | Provisionable | F0 Required | Supported Features | Owning Engine |
|---|---|---|---|---|
| `app_curriculum_flow` | Yes | Yes | F0 + F1–F15 | `schoolProvisioningService` + `provisioningCompositionEngine` |
| `app_cbt_sovereign` | Yes | Yes | F0, F1, F2, F5, F7, F8, F10 | `cbtLockdownService` + `provisioningOrchestrator` |
| `app_research_analytics` | No (planned) | No | F5, F10 (not provisionable standalone) | `unimplemented_standalone_runtime` |
| `app_curriculum_server` | No (control plane) | No | Platform control plane only | `controlPlaneRuntime` |

## 2. Feature-to-Engine, API, Database & Script Matrix
| Feature | Owning Engine | API Prefixes | Primary Tables | Scripts |
|---|---|---|---|---|
| `school_instance_iam` (F0) | `siratAuthService` + `centralOwnershipAssertionService` | `/api/v1/auth/school`, `/api/v1/sirat`, `/api/v1/central-iam/ownership` | `production.users`, `school_auth_configurations`, `session_refresh_tokens` | `run_migrations`, `provision_sirat_auth` |
| `school_administration` (F1) | `schoolAdminTemplateService` | `/api/v1/school-admin`, `/api/v1/schools` | `production.schools`, `classes`, `school_configurations` | `run_migrations`, `provision_tenant_db` |
| `student_guardian_management` (F2) | `studentLifecycleService` | `/api/v1/students`, `/api/v1/admissions`, `/api/v1/guardians` | `production.students` | `run_migrations` |
| `cf_hr` (F3) | `hrManagementService` | `/api/v1/hr` | `production.hr_*` (25 Forced-RLS tables) | `run_migrations`, `provision_cf_hr`, `provision_central_storage` |
| `attendance_punctuality` (F4) | `attendanceService` | `/api/v1/attendance`, `/api/v1/platform/attendance` | `attendance.attendance_devices`, `attendance_events` | `run_migrations` |
| `curriculum_intelligence` (F5) | `curriculumConsumptionService` + `centralAiGatewayService` | `/api/v1/curriculum`, `/api/v1/ai-advisor` | `production.curriculum_subjects`, `central_textbooks` | `run_migrations` |
| `lesson_planning_delivery` (F6) | `lessonPlanningService` | `/api/v1/lesson-notes`, `/api/v1/lesson-plans` | `production.lesson_plans` | `run_migrations` |
| `question_bank_assessment` (F7) | `schoolGeminiAssessmentService` + `serverAcademicPersistence` | `/api/v1/question-bank`, `/api/v1/assessments`, `/api/ai/exam-builder` | `production.instance_question_bank_items`, `school_assessment_papers` | `run_migrations` |
| `secure_cbt` (F8) | `cbtLockdownService` | `/api/v1/cbt` | `production.cbt_exams`, `cbt_attempts` | `run_migrations` |
| `adaptive_learning_remedial` (F9) | `adaptiveRemedialService` | `/api/v1/remedial` | `production.remedial_interventions` | `run_migrations` |
| `academic_records_reporting` (F10) | `academicRecordsService` + `academicAnalyticsService` | `/api/v1/academic-records`, `/api/v1/analytics` | `production.academic_records` | `run_migrations` |
| `school_finance` (F11) | `bursaryService` + `schoolFinanceAccountingService` | `/api/v1/bursary`, `/api/v1/school-finance` | `school_finance.fee_policies`, `settlement_account_requests` | `run_migrations`, `provision_tenant_db` |
| `parent_guardian_engagement` (F12) | `parentWardSecurityHubService` | `/api/v1/parent-hub` | `production.parent_ward_bindings` | `run_migrations` |
| `school_communications` (F13) | `schoolMessagingService` | `/api/v1/messaging` | `production.school_messages`, `school_message_templates` | `run_migrations` |
| `gate_security_pickup` (F14) | `campusLogisticsService` + `parentWardSecurityHubService` | `/api/v1/logistics/gate`, `/api/v1/parent-hub/pickup-passes` | `production.logistics_gate_events` | `run_migrations` |
| `campus_logistics` (F15) | `independentLogisticsService` + `campusLogisticsService` | `/api/v1/logistics/*`, `/api/v1/independent-logistics/*` | `production.logistics_configurations`, `logistics_library_items`, `logistics_hostel_buildings`, `logistics_transport_routes` | `run_migrations` (`provision_central_storage` only when `digital_library` child capability is selected) |
