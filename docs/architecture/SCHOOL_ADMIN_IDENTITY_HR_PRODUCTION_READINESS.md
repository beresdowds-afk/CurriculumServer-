# School Administration, School Identity & HR Management — Production Readiness Architecture

## 1. Architectural Ownership & Trust Boundaries

Curriculum Flow provisions **independently isolated school instances**. Every school instance owns its own institutional identity, staff register, academic records, student lifecycle, school-local user accounts, roles, sessions, HR recruitment pipeline, applicants, employee profiles, personnel documents, HR communications, reports, and immutable audit trails.

- **Zero Shared School Staff Pool / Zero Cross-School HR Registry**: Staff and applicants in School A are strictly scoped by `(tenant_id, school_id, application_instance_id)` and isolated via PostgreSQL `ENABLE` + `FORCE ROW LEVEL SECURITY`.
- **Zero Central IAM Bypass into HR**: Platform roles (`super_admin`, `control_plane`) are explicitly rejected by `assertSchoolBoundPrincipal` (`CENTRAL_IAM_HR_ACCESS_PROHIBITED`, HTTP 403).
- **Zero CMAG Coupling in HR**: `server/hr/*` contains zero imports or runtime calls to `server/messaging/*` (CMAG). All HR outbound notifications use the school instance's own encrypted provider channel (`production.hr_communication_channels`).
- **SCME & Secret Separation Preserved**: School-local HR communication credentials are encrypted per `(tenantId, applicationInstanceId, channel)` scope and never stored in plaintext or exposed in template metadata.

---

## 2. School Administration & School Identity Architecture

Authoritative modules:
- Repository: `server/db/schoolAdministrationRepository.ts`
- Authorization & Roles: `server/authorization/permissions.ts`, `server/authorization/siratAuthService.ts`, `server/authorization/schoolAdministrationGuards.ts`
- Migrations: `005`–`010`, `034_prompt1_school_admin_iam_provisioning.sql`, `107_school_admin_and_hr_production_readiness.sql`
- Frontend Workspaces: `src/components/UserProfilesTab.tsx`, `src/components/TeacherPoolTab.tsx`, `src/components/StudentRegistersTab.tsx`, `src/components/ClassGroupsTab.tsx`, `src/components/SchoolAdminAccessPage.tsx`

### Staff vs. User Account Distinction
- A **staff record** (`production.staff`) represents employment/institutional affiliation and can exist before any login account is provisioned.
- A **school user account / membership** (`production.users`, `production.tenant_memberships`) is provisioned explicitly through a time-limited, single-use, tenant-bound invitation token (`production.member_invitations`) and linked via explicit `/schools/me/staff/:id/link-user` or onboarding flows.
- Staff lifecycle transitions and role appointments append immutable rows to `production.staff_lifecycle_history` (Migration 107).

---

## 3. Canonical 12-Role School-Local RBAC Matrix

Defined in `CANONICAL_SCHOOL_ADMIN_AND_HR_ROLE_MATRIX` (`server/authorization/permissions.ts`) and seeded in PostgreSQL via Migrations `008`, `034`, `053`, and `107`:

| Role | School Admin Scope | HR Scope | Confidential HR (`hr.confidential.*`) | Platform Permissions |
| --- | --- | --- | --- | --- |
| `proprietor` | Full school governance | Full HR & approval | Yes | None |
| `principal` | Full operational administration | Recruitment, lifecycle, assignments, approvals | Yes | None |
| `ict_system_administrator` | School config, sessions, MFA, invitations | Directory read only | No | None |
| `school_admin` | Students, classes, admissions, staff directory, invitations | Directory read only | No | None |
| `teacher` | Classes & assigned students read | Directory read only | No | None |
| `non_teaching_staff` | School profile read | Directory read only | No | None |
| `parent` | Verified wards read | None | No | None |
| `student` | Own results & profile read | None | No | None |
| `hr_administrator` | Staff create/update | Full HR ops (except proprietor-only approval) | Yes | None |
| `hr_officer` | Staff read | Recruitment, applicants, interviews, non-confidential docs | No | None |
| `recruitment_officer` | Profile read | Vacancies, applicants, interviews, comms | No | None |
| `restricted_hr_reviewer` | Profile read | Applicants read & interview assessment only | No | None |

No job title implicitly inherits administrative or confidential HR permissions.

---

## 4. HR Management (CF-HR) Architecture

Authoritative modules:
- Service: `server/hr/hrManagementService.ts`
- Routes: `server/hr/routes.ts`
- Malware Scanner: `server/hr/documentScanner.ts`
- Communications: `server/hr/hrCommunicationService.ts`
- Frontend: `src/components/HrManagementWorkspace.tsx`, `src/components/PublicRecruitmentPortal.tsx`
- Migrations: `053_curriculum_flow_hr_management_template.sql`, `107_school_admin_and_hr_production_readiness.sql`

### Human-Gated Recruitment
- All recruitment stage transitions, shortlisting, interview assessments, offer approvals, and rejections require an authenticated human school actor. Automated rejection is prohibited by configuration validation (`prohibitAutomatedRejections: true`).
- Public job applicants (`production.hr_applicants`) never become school users automatically; onboarding requires explicit offer approval and acceptance.

### Employee Lifecycle & Immutable History
- Supports employee directory/profile, contracts (`POST /api/v1/hr/lifecycle/contracts`), probation/promotions/transfers/suspensions/reinstatements (`POST /api/v1/hr/lifecycle/transitions`), leave (`POST /api/v1/hr/lifecycle/leave`), training & CPD (`POST /api/v1/hr/lifecycle/training`), confidential appraisals (`POST /api/v1/hr/lifecycle/appraisals`), confidential disciplinary records (`POST /api/v1/hr/lifecycle/disciplinary`), and separations (`POST /api/v1/hr/lifecycle/separations`, `/hr/separations/applications`).
- `production.hr_employment_history` and `production.hr_audit_logs` enforce database-level `BEFORE UPDATE OR DELETE` immutability triggers.

---

## 5. HR Document Security & Fail-Closed Quarantine Policy

Implemented in `server/hr/documentScanner.ts` and `server/hr/hrManagementService.ts`:

1. **Allowlist & Size Enforcement**: Strict MIME allowlist (`application/pdf`, `image/png`, `image/jpeg`, `image/webp`, `.docx`, `text/plain`), sanitized filename validation, and per-school max size enforcement.
2. **Magic-Byte & Threat Inspection**: Verifies file headers against declared MIME type, calculates SHA-256 checksum, and blocks PE/ELF/Mach-O executables, EICAR signatures, embedded `<script>`/`javascript:`, PDF `/JavaScript`/`/OpenAction`/`/Launch`, and OOXML `vbaProject.bin` macros (`scan_status = 'blocked'`, HTTP 422).
3. **External ClamAV / ICAP Policy (`HR_CLAMAV_SCAN_URL`)**:
   - Blocks cloud metadata SSRF hosts (`169.254.169.254`, `metadata.google.internal`, `0.0.0.0`).
   - Under `NODE_ENV=production` or `HR_REQUIRE_EXTERNAL_MALWARE_SCANNER=true`: an absent or unreachable `HR_CLAMAV_SCAN_URL` **NEVER** produces a `'clean'` scan. Files fail closed into `scan_status = 'quarantined'`, write an immutable `'hr.document.quarantined'` audit event, and are blocked from download (`HTTP 423 DOCUMENT_QUARANTINED_UNSCANNED`).
   - Once ClamAV is reachable, authorized HR admins can re-scan via `POST /api/v1/hr/documents/:documentId/rescan` with mandatory SHA-256 integrity verification against the stored digest.

---

## 6. School-Local HR Communications & Retry Handling

Implemented in `server/hr/hrCommunicationService.ts`:
- Supports school-owned channels (`email`, `sms`, `whatsapp`) via encrypted per-instance credentials bound to `${tenantId}:${applicationInstanceId}:hr:${channel}` and private/metadata SSRF endpoint rejection.
- Supports all recruitment & lifecycle templates including `leave_notification`, `employment_notification`, `probation_confirmation`, and `separation_notification`.
- Unconfigured channels or failing providers are logged honestly as `retry_scheduled` (never falsely `sent`).
- `POST /api/v1/hr/communications/retry` processes queued messages with exponential backoff and transitions exhausted deliveries honestly to terminal `failed`.

---

## 7. Application Builder, Dependencies & Templates

- **School Administration Template**: `SCHOOL_ADMINISTRATION_PRODUCTION_TEMPLATE` (`school-standard` v1.0.0, `status: 'published'`, `provisionable: true`) supersedes the legacy `0.1.0` draft manifest (`SCHOOL_ADMINISTRATION_IDENTITY_TEMPLATE`, retained strictly non-provisionable for backward-compatible rejection tests).
- **HR Feature Template**: `HR_MANAGEMENT_FEATURE_TEMPLATE` (`feat_hr_management`, v1.0.0) declares mandatory dependencies `['feat_school_administration_identity', 'feat_central_storage_services']` and requires Migrations `[8, 9, 10, 34, 41, 47, 52, 53, 107]`.
- `resolveFeatureDependencyGraph(['feat_hr_management'])` guarantees deterministic topological installation order (`feat_school_administration_identity` and `feat_central_storage_services` installed before `feat_hr_management`).

---

## 8. 6-State / 5-Layer Readiness Model

Implemented in `evaluateSchoolAdminAndHrReadiness()` (`server/features/provisioningReadinessEngine.ts`):

- **6 Canonical States**: `not_started`, `implemented`, `configured`, `ready`, `degraded`, `disabled`.
- **5 Distinct Layers**:
  1. `codeReadiness`
  2. `templateReadiness`
  3. `provisioningReadiness`
  4. `perSchoolOperationalReadiness`
  5. `platformWideReadiness`
- External runtime dependencies (`HR_CLAMAV_SCAN_URL`, school HR email provider, live PostgreSQL RLS runtime verification) are evaluated explicitly. Missing external dependencies cause HR operational/platform readiness to report `degraded` — never falsely `ready`.

---

## 9. Deployment, Rollback & Operational Verification

1. **Apply Migrations**: Apply Migrations `005`–`010`, `034`, `053`, and `107` in sequence against PostgreSQL using the migration runner.
2. **Configure Runtime Environment**:
   - Configure `HR_CLAMAV_SCAN_URL` to a trusted ClamAV/ICAP scanning service in production (and `HR_REQUIRE_EXTERNAL_MALWARE_SCANNER=true` in staging if enforcing strict quarantine).
   - Configure each provisioned school's own HR email provider credentials inside its HR Settings tab (`PUT /api/v1/hr/communications/channels`).
3. **Rollback**:
   - Migration 107 rollback script: `src/db/migrations/rollbacks/107_school_admin_and_hr_production_readiness.rollback.sql`.
   - Disable public recruitment portal via `PATCH /api/v1/hr/config` without deleting immutable employment history or audit logs.
4. **Acceptance Test Suites**:
   - `server/hr/schoolAdminAndHrProductionReadiness.test.ts` (12-role RBAC, 10 two-school isolation scenarios, fail-closed quarantine & rescan, communication retries & zero-CMAG check, 5-layer readiness)
   - `server/hr/hrManagement.test.ts`
   - `src/components/HrManagementUi.test.tsx`
   - `server/db/prompt1Administration.test.ts`
   - `server/db/schoolAdministrationTemplate.test.ts`
   - `server/features/provisioningReadiness.test.ts`
   - `server/provisioning/endToEndSchoolProvisioning.test.ts`
