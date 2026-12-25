# Examination Ecosystem Security Report (Deliverable C)

## 1. Threat Model & Trust Boundaries
| Threat | Mitigation Implemented | Enforcement Layer |
|---|---|---|
| Cross-school tenant/instance data access or header/body spoofing | Unified `checkNoExaminationTenantTampering()` middleware rejects mismatched `tenantId`, `schoolId`, or `applicationInstanceId` in headers, query, or body across `/assessments/*`, `/question-bank/*`, `/assessment-blueprints/*`, and `/cbt/*`. Database enforces `FORCE ROW LEVEL SECURITY` with `verified_authorization_context_kind() = 'tenant'` on all 22 tables plus tenant-immutability triggers. | Express middleware + PostgreSQL Forced RLS (Migration `097`) |
| Cross-school question text leakage during uniqueness checks | Cross-school uniqueness stores only one-way SHA-256 stem/skeleton hashes, 64-bit SimHash, anonymized token vectors, and salted `school_scope_hash`. No school's question text or school name is ever exposed to another school. | `uniquenessEngine.ts` + `assessmentRepository.ts` |
| Student access to answer keys, marking schemes, draft exams, or unpublished/other-student results | Student-safe views and CBT payloads strip `correctAnswer`, `correctOption`, `explanation`, and `markingScheme`. `listExams()` hides `draft`/`pending_dual_approval`/`cancelled` exams from candidate roles. `getConfidentialMarkingScheme()` requires `assessments.marking_scheme.read` and audits every granted/denied access. `getStudentPublishedResult()` restricts candidates strictly to their own `published`/`reissued` result and strips internal `moderatorNotes`. | `assessmentGenerationService.ts` + `cbtLockdownService.ts` |
| Self-approval of examinations or examination results | Separation of duties (`assertSeparationOfDuties()`) blocks creators from approving their own exam papers (`403 SEPARATION_OF_DUTIES_VIOLATION`) and blocks markers from approving their own marked results (`403 SEPARATION_OF_DUTIES_VIOLATION`). | `examinationEcosystemContract.ts`, `assessmentGenerationService.ts`, `cbtLockdownService.ts` |
| Duplicate CBT exam attempts or student invigilator privilege escalation | `startOrResumeCandidateSession()` checks all prior candidate sessions and blocks re-entry after `submitted`/`auto_submitted`/`terminated` (`409 CONFLICT`). `invigilatorAction()` and `listInvigilatorSessions()` enforce `assertStaffRole()` and strict `application_instance_id` ownership. | `cbtLockdownService.ts` |
| Post-publication score tampering or audit trail erasure | `production.exam_result_score_audit_logs` has a PostgreSQL `BEFORE UPDATE OR DELETE` trigger that raises an exception on any mutation attempt. Published results cannot be overwritten via `markSubmission()` or `moderateSubmission()` and can only be updated through audited appeal resolution (`result_version + 1`). | Migration `097` + `cbtLockdownService.ts` |
| CSV/XLSX spreadsheet formula injection on bulk import | `sanitizeSpreadsheetText()` neutralizes leading `=`, `+`, `-`, `@`, tab, and carriage return cells during preview and commit. | `bulkImportParser.ts` |
| Unbounded AI cost or runaway generation | `assertSchoolAiQuotaAllowsGeneration()` enforces suspension status, concurrent job caps, daily/monthly token limits, and monthly USD cost caps (`429 AI_QUOTA_EXCEEDED`) before invoking Gemini. | `assessmentGenerationService.ts` + Migration `097` |

## 2. Browser vs. Managed Kiosk Security Boundary (Honest Disclosure)
Browser JavaScript in `SecureCbtLockdownWorkspace.tsx` provides server-synchronized deadlines, single-device session locking, idempotent autosave/submission, and server-persisted telemetry for fullscreen exit, window blur, and tab switching. True OS-level process blocking, virtual-machine detection, and hardware shortcut suppression require an institution-managed kiosk profile (ChromeOS Assessment Mode, Safe Exam Browser, or macOS Assessment Mode).

## 3. Permissions Seeded in Migration `097`
- `assessments.results.approve`
- `assessments.results.publish`
- `assessments.results.read_own`
- `assessments.appeals.manage`
