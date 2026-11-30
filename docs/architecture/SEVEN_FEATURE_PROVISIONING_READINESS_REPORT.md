# Seven-Feature Provisioning Readiness Report

**Scope**: Curriculum Server — Seven Feature Provisioning Readiness Remediation  
**Evaluation Basis**: Deterministic readiness engine (`evaluateAllSevenFeaturesReadiness`), Forced-RLS SQL migration `051_seven_feature_provisioning_readiness.sql`, capability registry lockdown (`PRODUCTION_CAPABILITIES`), and automated acceptance suites.  
**Honesty Disclosure**: All 7 features reach `PROVISIONABLE` (verified engineering, templates, dependencies, tenant isolation, and automated acceptance tests). None are falsely claimed as `PROVISIONED` or live-verified against external PostgreSQL 16 or live Gemini API credentials, which are not configured in this build environment.

## Summary Matrix

| No. | Feature / Service | Canonical ID | Ownership | Template Version | Lifecycle State | Mandatory Dependencies | Conditional / Optional Dependencies |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2 | Student & Guardian Registration | `feat_student_registration` | Curriculum Flow | `tpl_student_registration@1.0.0` | `PROVISIONABLE` | `feat_school_administration_identity` | Optional: `central_messaging` |
| 5 | AI Curriculum Advisor | `ai_curriculum_advisor` | Curriculum Flow | `tpl_ai_curriculum_advisor@1.0.0` | `PROVISIONABLE` | `feat_school_administration_identity`, `central_ai_gateway` | Optional: `central_curriculum` |
| 6 | Lesson Planning and Approval | `feat_lesson_planning_approval` | Curriculum Flow | `tpl_lesson_planning_approval@1.0.0` | `PROVISIONABLE` | `feat_school_administration_identity` | Conditional: `central_ai_gateway` (when `enableAiDrafting=true`); Optional: `central_messaging`, `feat_central_storage_services` |
| 7 | Teacher Delivery Tracking | `feat_teacher_delivery_tracking` | Curriculum Flow | `tpl_teacher_delivery_tracking@1.0.0` | `PROVISIONABLE` | `feat_school_administration_identity` | Optional: `feat_lesson_planning_approval`, `central_curriculum` |
| 11 | Question Bank | `feat_question_bank` | Curriculum Flow | `tpl_question_bank@1.0.0` | `PROVISIONABLE` | `feat_school_administration_identity` | Conditional: `central_ai_gateway` (when `enableAiQuestionGeneration=true`); Optional: `feat_cbt_examination`, `feat_teacher_delivery_tracking` |
| 16 | Academic Analytics | `feat_academic_analytics` | Curriculum Flow | `tpl_academic_analytics@1.0.0` | `PROVISIONABLE` | `feat_school_administration_identity` | Optional (disclosed when absent): `feat_teacher_delivery_tracking`, `feat_lesson_planning_approval`, `feat_question_bank`, `feat_results_processing` |
| 30 | Central AI Gateway | `central_ai_gateway` | Curriculum Server (Shared Service) | `tpl_central_ai_gateway@1.0.0` | `PROVISIONABLE` | None (root shared service) | None |

## Key Remediation Highlights
1. **Strict Separation of Responsibilities**:
   - Lesson Planning & Approval (`feat_lesson_planning_approval`) operates independently from Teacher Delivery Tracking (`feat_teacher_delivery_tracking`) with immutable version history, formal submit/resubmit/approve/reject transitions, self-approval protection, and mandatory rejection reasons.
   - Question Bank (`feat_question_bank`) operates independently of CBT (`feat_cbt_examination`) and conditionally binds `central_ai_gateway` only when AI generation is enabled, attaching school-specific variation seeds and SHA-256 originality fingerprints.
   - Academic Analytics (`feat_academic_analytics`) computes live PostgreSQL aggregations, enforces role-based visibility (`school_wide` vs `teacher_assigned_only`, blocking students/parents), and transparently discloses `unavailableAnalytics` whenever optional upstream features are disabled — with zero static fixtures or synthetic fallback data.
   - Central AI Gateway (`central_ai_gateway`) is registered in `CENTRAL_SHARED_SERVICE_REGISTRY` and `ARCHITECTURE_BOUNDARIES.central_shared_services`, exposes `/api/v1/shared/ai-gateway/(discovery|health|authorization)`, enforces strict per-instance entitlements, and integrates a fail-closed circuit breaker on `GoogleGeminiProviderAdapter`.
2. **Database & Forced RLS Isolation**:
   - Migration `051_seven_feature_provisioning_readiness.sql` creates and hardens all 8 new tenant tables with `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` scoped by `app.tenant_id`.
3. **Externally Blocked Verifications**:
   - Live PostgreSQL 16 integration run (no `DATABASE_URL` configured in this sandbox).
   - Live Google Gemini API inference test (no `GEMINI_API_KEY` configured in this sandbox).
