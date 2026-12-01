# Curriculum Flow Human Resource Management Suite (CF-HR)

- **Feature ID:** `feat_hr_management`
- **Template ID:** `curriculum-flow-hr-management`
- **Template Version:** `1.0.0`
- **Database Migration:** `053_curriculum_flow_hr_management_template.sql`
- **Capabilities:** `hr_management_public_portal`, `hr_management_school_suite`

## 1. Strict School-Instance Ownership & Architectural Boundaries

Every provisioned Curriculum Flow school instance independently owns and operates its complete HR suite:

- **100% School-Instance Owned Data:** Vacancies, recruitment campaigns, public job applications, applicant profiles, interview schedules, panel assessments, employment offers, onboarding records, extended employee profiles (`production.staff`), scanned personnel documents, contracts, immutable employment lifecycle history, Principal staff assignments, probation/leave/training/appraisal/disciplinary/separation records, school-provisioned HR email/messaging channels & logs, 15 HR reports, and immutable school-local HR audit logs.
- **Strictly Prohibited Shared Structures (Zero Tolerance):**
  - No shared staff pool across schools.
  - No central employee registry or cross-school applicant database.
  - No central personnel document repository.
  - No cross-school identity matching or automatic profile linking by email or phone.
  - **ZERO Central IAM dependency:** Central IAM `super_admin` / `control_plane` tokens are explicitly rejected (`CENTRAL_IAM_HR_ACCESS_PROHIBITED`, HTTP 403). CF-HR uses strictly school-local authentication and school-local RBAC.
  - **ZERO CMAG dependency:** HR communications are sent exclusively through each school instance's own encrypted email/messaging channel (`server/hr/hrCommunicationService.ts`) with zero imports or calls to `server/messaging/*` or CMAG.

## 2. Database Schema & Immutability Controls (`053_curriculum_flow_hr_management_template.sql`)

- **Non-Destructive Extensions:** Extends `production.school_departments` and `production.staff` in place (avoiding duplicate employee tables) and extends `production.central_storage_objects` consumer module allowlist with `'hr_management'`.
- **25 Forced-RLS School-Isolated Tables (`production.hr_*`):** Every table enforces `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` with tenant isolation policies and `prevent_tenant_id_change` triggers.
- **Append-Only Immutability Triggers:** `production.hr_employment_history` and `production.hr_audit_logs` enforce PostgreSQL `BEFORE UPDATE OR DELETE` triggers rejecting any mutation or deletion.

## 3. Security Controls

- **Real Byte-Level Document Validation & Malware Scanning (`server/hr/documentScanner.ts`):** Validates MIME allowlist, file size ceiling, sanitized filenames, magic-byte file headers (`%PDF-`, PNG, JPEG, WebP, DOCX `PK\x03\x04`, UTF-8 text), SHA-256 digests, active-content/executable threat detection (EICAR, PE `MZ`, ELF, Mach-O, embedded scripts, PDF `/JavaScript`/`/Launch`/`/OpenAction`, OOXML `vbaProject.bin`), and optional live ClamAV HTTP scan hook (`HR_CLAMAV_SCAN_URL`). Downloads are strictly blocked unless `scan_status = 'clean'` and caller holds required permissions (including `hr.confidential.read` for confidential documents).
- **Applicant vs. Employee Separation:** Public recruitment applicants never gain school user accounts or sessions automatically. A school-local `production.staff` record is only created upon approved offer issuance, candidate acceptance, and explicit HR onboarding.
- **Independent Staff Movement (School A → School B):** Resignation or separation at School A marks School A's employee record `departed`, retains School A's documents/audit trail under retention policy, and revokes **only** School A's sessions and membership. Applying to School B creates a completely independent applicant, document set, verification, employee profile, and local account in School B; revoking School A never touches School B.
- **Human-Gated Recruitment:** Automated rejections or AI-driven hiring decisions are strictly blocked (`AI_DECISION_PROHIBITED`, HTTP 400).
- **Principal Anti-Escalation:** Principal staff assignments enforce `DELEGATED_AUTHORITY_ESCALATION_DENIED` (HTTP 403) so delegated authority can never exceed the approver's own school-local permissions.

## 4. Provisioning, Upgrade & Rollback

### Provisioning a School Instance
1. Apply migration `053_curriculum_flow_hr_management_template.sql` against PostgreSQL (or run `./scripts/provision-cf-hr.sh`).
2. Select `feat_hr_management` in the school instance's feature configuration (dependencies `feat_school_administration_identity` and `feat_central_storage_services` are resolved automatically by `resolveFeatureDependencyGraph`).
3. Execute provisioning via `FeatureProvisioningOrchestrator` and `HrManagementService.provisionHrForInstanceInTransaction(...)` to seed school-local HR configuration, default departments, and default HR communication templates.
4. Configure the school's own encrypted HR email/messaging provider via `PUT /api/v1/hr/communications/channels` (never shared across schools).

### Safe Rollback
- Forward-only SQL migrations are preserved (never dropped destructively on production data).
- To disable CF-HR for a school instance without data loss, disable `recruitmentPortalEnabled` via `PATCH /api/v1/hr/config` and mark the provisioning run rolled back via `FeatureProvisioningOrchestrator.rollbackRun(...)`, preserving immutable employment history and audit trails under school retention rules.

## 5. Honest Readiness Classification

- **Implemented & Provisioning-Ready:** Complete schema migration (`053`), Forced RLS, append-only immutability triggers, backend engine, real byte-level document scanner, school-local encrypted communications service, 28 HTTP routes registered in `PRODUCTION_CAPABILITIES`, reusable React workspace & public career portal, provisioning template & readiness engine registration, and automated functional/two-school isolation/security/provisioning tests.
- **Production-Ready Prerequisites (Environment-Dependent):** Live PostgreSQL execution of migration `053`, live school-configured HTTPS/SMTP HR email provider credentials, durable private object storage credentials (`CENTRAL_STORAGE_*` or GCS bucket), and optional live ClamAV scanner service (`HR_CLAMAV_SCAN_URL`).
