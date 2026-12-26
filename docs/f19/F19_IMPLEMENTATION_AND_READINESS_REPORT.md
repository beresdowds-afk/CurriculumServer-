# F19 — Curriculum-Aware Assignment & Homework Management System (AHMS)
## Implementation, Security, Governance & Production Readiness Report

### 1. Executive Architectural Summary
F19 (**Assignment & Homework Management System — AHMS**) has been implemented as a strictly school-owned, Curriculum Flow-exclusive feature provisioned exclusively under Curriculum Server Control Plane authority.

#### Non-Negotiable Boundaries Enforced
- **School-Instance Exclusivity:** F19 is provisioned per school instance via `F19ControlPlaneProvisioningService` and `control_plane.f19_school_feature_entitlements`. Any attempt to activate, provision, or invoke F19 from `teachers_suite`, `teachers_suite_pwa`, `f0_teachers_suite`, or independent personal subscriptions fails closed (`403 F19_TEACHERS_SUITE_PROHIBITED`). Zero F19 UI or routes exist in Teacher's Suite PWA.
- **School Ownership & Strict Tenant Isolation:** All 16 academic tables under `production.f19_*` enforce PostgreSQL `ENABLE` and `FORCE ROW LEVEL SECURITY` bound to verified tenant context (`production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id()`).
- **Central AI Gateway & Vertex AI Governance:** Extended `packages/shared-types/src/aiGatewayContracts.ts`, `server/ai/capabilityRegistry.ts` (`ASSIGNMENT_GENERATION` restricted strictly to `CURRICULUM_FLOW` and `SCHOOL_INSTANCE`), `server/ai/promptOrchestrator.ts`, and `server/ai/responseValidator.ts`.
- **Teacher Authority & Answer Key Protection:** Student and parent endpoints return `F19StudentSafeAssignment` / `F19ParentAssignmentView` projections that permanently omit `suggestedAnswer`, `markingRubric`, and `markingScheme`. AI-assisted subjective grading drafts can never release without explicit teacher sign-off (enforced in both service logic and PostgreSQL `CHECK (NOT results_released_to_student OR teacher_approved)`).
- **Primary-School Minor Parent Notification Gate:** Enforced strictly server-side using all 6 criteria (active enrolment, `schoolLevel === 'primary'`, verified minor age `< 13`, verified parent relationship, active guardian account with academic access, and verified WhatsApp consent for CMag messages). Secondary-school (`junior_secondary`, `senior_secondary`) parent requests fail closed (`403 F19_SECONDARY_PARENT_NOTIFICATION_PROHIBITED`).
- **CMag WhatsApp Integration:** Fault-isolated WhatsApp dispatch with deterministic idempotency keys (`f19:{tenantId}:{assignmentId}:v{version}:{recipientKind}:{recipientId}`), duplicate prevention, delivery outbox tracking, and retries. Failed WhatsApp delivery never invalidates Student Portal publication.

---

### 2. Implemented Artifacts Across All 8 Stages

| Stage | Deliverables |
|---|---|
| Stage 1 — Audit & Alignment | Verified Control Plane, Central AI Gateway, CMag, NERDC resolver, Teacher/Student/Parent portals, and regression test invariants (`CANONICAL_SCHOOL_FEATURE_IDS = 15`, `REUSABLE_FEATURE_IDS = 5`). |
| Stage 2 — Schema & Provisioning | `packages/shared-types/src/f19Assignments.ts`, `src/db/migrations/101_f19_assignment_homework_management.sql`, `src/db/migrations/rollback/101_f19_assignment_homework_management.down.sql`, `server/f19Assignments/f19ProvisioningService.ts`. |
| Stage 3 — Vertex AI & 3 Pedagogical Modes | Extended `aiGatewayContracts.ts`, `capabilityRegistry.ts`, `promptOrchestrator.ts`, `responseValidator.ts`, and implemented `F19AssignmentService` (`retrospective_assessment`, `prospective_preparation`, `reinforcement_remediation`). |
| Stage 4 — Teacher Assignment Studio | `src/services/f19AssignmentsClient.ts`, `src/components/TeacherF19AssignmentStudio.tsx`, integrated into `src/components/TeacherDashboardTab.tsx`. |
| Stage 5 — Student Assignment Centre | `src/components/StudentF19AssignmentCentre.tsx`, integrated into `src/components/StudentDashboardTab.tsx`. |
| Stage 6 — CMag WhatsApp & Primary Parent Monitor | `src/components/ParentF19AssignmentMonitor.tsx`, integrated into `src/components/ParentDashboardTab.tsx` alongside Primary 5A eligible minor & secondary wards. |
| Stage 7 — Assessment, AI Draft Review & Analytics | Objective auto-grading, AI subjective draft assist, teacher approval/release gate, CMag delivery outbox & retry, and topic learning-gap analytics in `F19AssignmentService` & `TeacherF19AssignmentStudio`. |
| Stage 8 — Verification & Governance | `server/f19Assignments/f19Routes.ts` mounted at `/api/v1/f19/*` in `server.ts`, 25-requirement automated test suite `server/f19Assignments/f19Assignments.test.ts`, migration static verification, regression verification, full build & lint. |

---

### 3. API Endpoints (`/api/v1/f19/*`)
All endpoints enforce verified authentication headers/context (`401` if missing) and reject Teacher's Suite origins (`403`).
- **Provisioning:** `GET /f19/provisioning/status`, `POST /f19/provisioning/activate`, `POST /f19/provisioning/suspend`, `POST /f19/provisioning/deactivate`
- **Teacher Studio:** `GET /f19/students`, `GET /f19/assignments`, `GET /f19/assignments/:assignmentId`, `POST /f19/assignments`, `POST /f19/assignments/generate-ai`, `PUT /f19/assignments/:assignmentId`, `POST /f19/assignments/:assignmentId/approve`, `POST /f19/assignments/:assignmentId/schedule`, `POST /f19/assignments/:assignmentId/publish`, `POST /f19/assignments/:assignmentId/extend-deadline`, `POST /f19/assignments/:assignmentId/withdraw`, `POST /f19/assignments/:assignmentId/duplicate`, `POST /f19/assignments/:assignmentId/archive`
- **Grading & Feedback:** `GET /f19/assignments/:assignmentId/submissions`, `POST /f19/submissions/:submissionId/ai-draft-grade`, `POST /f19/submissions/:submissionId/grade`, `POST /f19/submissions/:submissionId/release`
- **Student Portal:** `GET /f19/student/assignments`, `GET /f19/student/assignments/:assignmentId`, `POST /f19/student/assignments/:assignmentId/submit`
- **Primary-School Parent Monitor:** `GET /f19/parent/wards/:studentId/assignments`
- **CMag Delivery & Analytics:** `GET /f19/delivery-outbox`, `POST /f19/delivery-outbox/:outboxId/retry`, `GET /f19/analytics`, `GET /f19/audit`

---

### 4. Production Deployment Prerequisites (Approval-Gated)
No live GCP infrastructure, Cloud SQL migrations, or production Cloud Run deployments were modified without explicit approval. Before promoting F19 to live school instances:
1. Run migration `101_f19_assignment_homework_management.sql` against the target Cloud SQL PostgreSQL instance (reversible via `rollback/101_f19_assignment_homework_management.down.sql`).
2. Confirm live Central AI Gateway Vertex AI service-account impersonation (`backend-runtime` -> dedicated Gemini service account) is enabled for the `ASSIGNMENT_GENERATION` and `MARKING_ASSISTANCE` capabilities.
3. Attach the school's live WhatsApp Business template approvals inside CMag (`f19_student_assignment_published` and `f19_primary_parent_assignment_notice`).
4. Bind tenant-scoped object storage buckets and antivirus scanning for uploaded student submission attachments.
