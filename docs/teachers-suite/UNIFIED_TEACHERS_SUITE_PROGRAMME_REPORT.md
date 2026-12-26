# Curriculum Server — Unified Teacher's Suite Implementation Programme (Stages 1–8 Report)

## Executive Summary

This report documents the end-to-end engineering delivery of the **Unified Teacher's Suite Ecosystem** integrated into the existing **Curriculum Server** repository without duplicating identity, billing, AI, or school-instance engines.

Core principle enforced throughout backend services, SQL migrations, HTTP routes, and the standalone PWA:

> **One individual identity (`CSUID`). One individually owned Teacher's Suite workspace. One verified subscription owner. No unauthorized access by another person.**

---

## Stage 1 — Repository Audit & Reuse Decisions

| Existing Capability | Location | Reuse / Extension Strategy |
| --- | --- | --- |
| Central AI Gateway & Vertex AI Governance | `server/ai/capabilityRegistry.ts`, `promptOrchestrator.ts`, `responseValidator.ts`, `packages/shared-types/src/aiGatewayContracts.ts` | Extended existing registry with `TEACHERS_SUITE` application, `LECTURE_NOTES_GENERATION` (`f16_lecture_notes`), and `TEACHING_GUIDE_GENERATION` (`f17_teaching_guide`) restricted strictly to `TEACHERS_SUITE`. Zero competing AI gateway created. |
| Central Control Plane Price Book | `server/commercial/defaultDraftPriceBook.ts`, `server/commercial/commercialPlatformEngine.ts` | Added configurable seed items `TEACHERS_SUITE_TERM` (₦13,000 / 4 months / 7-day grace) and `TEACHERS_SUITE_ACADEMIC_SESSION` (₦35,000 / 12 months / 3 terms / 7-day grace) while preserving institutional school `publicPlans` isolation. |
| School Instance Feature Architecture (F0, F1–F15) | `packages/shared-types/src/canonicalSchoolFeatureArchitecture.ts` | Preserved unchanged (zero F16/F17 added to school catalog; `canonicalFeatureArchitecture.test.ts` remains 100% green). |
| School Lesson Planning | `server/lessonPlanning/` | Preserved intact for school instances; added independent personal Teacher's Suite lesson notes with explicit provenance (`independent_personal` vs `school_instance`). |
| NERDC Curriculum Corpus | `src/data/nerdcDatabase.ts` | Reused directly in `server/teachersSuite/curriculumIntelligenceResolver.ts` to ground F16/F17 outputs in official NERDC subjects, themes, topics, and objectives without fabrication. |
| PDF Generation Engine | `jspdf` (`^4.2.1` in `package.json`) | Reused directly to generate genuine binary `%PDF-1.x` formatted educational PDFs with SHA-256 checksums. |
| Cloud SQL Governance | `server/db/databaseAllocationAndCloudSqlGovernance.ts` | Registered `CANONICAL_TEACHERS_SUITE_CLOUD_SQL_CONFIG` (`curriculum-teachers-suite-postgres` / `curriculum_teachers_suite`, PostgreSQL 17, private IP only, `APPROVAL_GATED_NOT_PROVISIONED`). |

---

## Stage 2 — Identity, Data Isolation & F0 Exclusive Access Architecture

### Migrations Added
1. **Central Control Plane Bridge (`src/db/migrations/100_csuid_and_teachers_suite_bridge.sql`)**
   - `control_plane.csuid_identities`, `csuid_school_memberships`, `teacher_trcn_verifications`, `teachers_suite_ownership_registry`, `teachers_suite_ownership_transfers`.
   - School-scoped F18 publication bridge tables (`production.f18_student_lecture_note_publications`, `f18_student_publication_distributions`, `f18_student_access_audit`) with verified tenant RLS (`FORCE ROW LEVEL SECURITY`).
   - Verified with `npm run test:migrations:static` (`count: 100`, `supabaseCompatible: true`).
2. **Standalone Dedicated Teacher's Suite Cloud SQL Schema (`src/db/teachers-suite-migrations/001_teachers_suite_foundation.sql`)**
   - PostgreSQL 17 native schema (`teachers_suite.*`, zero Supabase dependencies).
   - 9 tables with `ENABLE` + `FORCE ROW LEVEL SECURITY` bound to `app.current_csuid` plus `enforce_immutable_owner_csuid()` trigger.

### F0 Exclusive Ownership Enforcement (`server/teachersSuite/f0TeacherIdentityService.ts`)
- **Universal Portable CSUID**: Single human identity shared across products; joining or leaving any school never alters personal workspace ownership, subscription, or personal content.
- **TRCN Professional Verification Separation**: `submitTrcnVerification` explicitly sets `grantsAuthentication: false` and `grantsWorkspaceAccess: false`; TRCN-only login attempts fail closed with `F0_TRCN_CANNOT_AUTHENTICATE` (HTTP 401).
- **7-Step Server-Side Verification Gate (`verifyExclusiveOwnerAccess`)**: Verifies HMAC-signed session token, active/non-revoked session, active CSUID status, blocks client-supplied `csuid` / `workspaceId` / `subscriptionId` tampering, verifies `resolvedCsuid === workspace.ownerCsuid`, enforces active vs grace-period vs expired read-only entitlement, and writes structured security audit events.
- **Ownership Transfer Protection**: Default-deny unless formally approved with PIAM verification, independent approver, and signed owner consent; immediately revokes prior owner sessions.

---

## Stage 3 — Curriculum Authority Hierarchy & Central AI Governance

`server/teachersSuite/curriculumIntelligenceResolver.ts` enforces the 6-level authority hierarchy:
1. Official curriculum requirements (`NERDC_SUBJECTS_DATABASE`)
2. Official learning objectives
3. Approved textbook extracts
4. Teacher-approved lesson notes
5. Teacher-prepared F16 lecture notes
6. Teacher contextual preferences (lowest precedence; attempts to skip/override official curriculum are flagged as conflicts)

Missing syllabus entries or textbook sections are reported transparently in `missingSources` without fabricating syllabus codes or textbook references. All F16 and F17 generation runs through `assertSafePromptPayload`, `buildOrchestratedPrompt`, and `validateAiResponse` from `server/ai/`, metered per owner subscription quota.

---

## Stages 4–7 — Personal Lesson Notes, F16, F17, F18, PDF Export & Independent PWA

- **Backend Service & Router**: `server/teachersSuite/teachersSuiteContentService.ts` and `server/teachersSuite/teachersSuiteRoutes.ts` mounted in `server.ts` under `/api/v1/teachers-suite/*` and `/api/v1/f18/student/*` with `Cache-Control: no-store, private`.
- **Personal Lesson Notes**: Provenance `'independent_personal'`, versioned, approvable, exportable to PDF.
- **F16 Lecture Notes**: Structured curriculum-grounded sections, iterative versioned editing (which invalidates prior approval until re-approved), explicit teacher approval gating F18 eligibility, and formatted PDF export.
- **F17 Teaching Guide**: Synthesizes approved Lesson Notes + F16 Lecture Notes into timed classroom sequences, differentiation, misconceptions with corrective guidance, formative checks, homework, and PDF export.
- **F18 Student Lecture Notes & Curriculum Flow Interoperability**:
  - Publication requires verified owner + active school affiliation + approved F16 + `schoolAuthorizationReference`.
  - Student consumption (`StudentF18LectureNotesLibrary` embedded in `src/components/StudentDashboardTab.tsx`) strictly enforces `(tenantId, schoolId, classGrade, academicSession)` and `status === 'published'`, with withdrawal and full student access auditing.
  - Optional WhatsApp notification dispatches via injectable CMAG channel port without exposing private storage URLs.
- **Independent Installable Teacher's Suite PWA**:
  - Dedicated Vite PWA app (`apps/teachers-suite/`, `vite.teachers-suite.config.ts` -> `dist/teachers-suite-app`) using `vite-plugin-pwa`.
  - Genuine PNG icons (`public/pwa-192x192.png`, `public/pwa-512x512.png`, `public/pwa-maskable-512x512.png`, `public/apple-touch-icon.png`).
  - `PWAInstallButton`, `OfflineIndicator`, F0 unauthenticated entry gate, logout session + Cache Storage wipe, and `NetworkOnly` Workbox policy for all `/api/*` paths.

---

## Stage 8 — Verification Matrix & Deployment Readiness

### Mandatory 10 F0 Negative & Positive Security Tests (`server/teachersSuite/teachersSuite.test.ts`)

| # | Scenario | Verification Result |
| --- | --- | --- |
| 1 | Correct subscribed owner accesses own workspace | **PASS** (200 / verified owner context) |
| 2 | Different authenticated teacher accesses another owner's workspace | **PASS** (403 `F0_OWNER_MISMATCH_DENIED`, zero info disclosure) |
| 3 | School administrator without personal entitlement attempts access | **PASS** (403 `F0_OWNER_MISMATCH_DENIED`) |
| 4 | Unsubscribed authenticated teacher attempts workspace entry | **PASS** (402 `F0_SUBSCRIPTION_REQUIRED`) |
| 5 | Subscription + grace expiry disables active AI/editing while preserving owner read-only personal access (never transferred to school admin) | **PASS** (402 on writes, owner read preserved, school admin denied) |
| 6 | Manipulated `csuid`, `workspaceId`, or `subscriptionId` parameters | **PASS** (403 blocked + security audit emitted) |
| 7 | Revoked, expired, or forged session token | **PASS** (401 `F0_SESSION_REVOKED` / `F0_SESSION_INVALID`) |
| 8 | Direct document URL/ID download by another authenticated teacher | **PASS** (403 `F0_OWNER_MISMATCH_DENIED`) |
| 9 | Teacher joins and leaves school — personal CSUID, workspace, subscription & notes preserved | **PASS** (100% independent) |
| 10 | Unauthorized ownership transfer denied; PIAM + owner-consent transfer succeeds & revokes old sessions | **PASS** (403 denied; authorized transfer revokes prior sessions) |

### Cloud Build & Cloud Run Deployment Manifests (Zero GitHub Actions)
- `deploy/cloud-run/teachers-suite-service.yaml` (least-privilege frontend service account; zero direct Cloud SQL/Vertex AI/Secret Manager access)
- `deploy/cloud-build/deploy-teachers-suite.cloudbuild.yaml` (authoritative Cloud Build pipeline with approval gate `_DEPLOY_TO_CLOUD_RUN="false"`)

### Honest Classification of Live Cloud Prerequisites (Approval-Gated, Not Provisioned)
1. **Dedicated Teacher's Suite Cloud SQL Instance (`curriculum-teachers-suite-postgres`, PG17, `europe-west1`)**: Schema migration (`001_teachers_suite_foundation.sql`) and registry config are ready; live GCP instance provisioning requires explicit human approval.
2. **Central Control Plane Migration `100`**: Statically verified; execution against production Cloud SQL requires controlled maintenance window & approval.
3. **Cloud Run `teachers-suite-pwa` Service & Custom Domain / TLS**: Service manifest and Cloud Build pipeline are ready; live deployment requires explicit approval (`_DEPLOY_TO_CLOUD_RUN=true`) and production `TEACHERS_SUITE_SESSION_SECRET` binding in Secret Manager.
4. **Live Vertex AI Impersonation & CMAG WhatsApp Provider Credentials**: Backend ports wire cleanly into the existing Central AI Gateway and CMAG infrastructure; live inference/WhatsApp dispatch requires production GCP IAM impersonation and provider credentials in the deployed Cloud Run runtime.
