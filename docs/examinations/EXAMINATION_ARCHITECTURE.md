# Unified School Examination Ecosystem Architecture (Deliverable B)

## 1. Three-Subsystem Ownership Contract
Curriculum Server's school-instance examination platform is intentionally partitioned into three cohesive, non-overlapping domains unified by `/server/assessments/examinationEcosystemContract.ts` and `/packages/shared-types/src/assessmentGeneration.ts`:

1. **`server/questionBank/` — Authoring, Curation & Blueprints**
   - Owns school-scoped question banks, curated NERDC seed datasets, CSV/XLSX/JSON bulk import with spreadsheet formula sanitization, question review/version history (`pending_review`, `approved`, `changes_requested`, `rejected`, `archived`), and blueprint-driven exam construction (supporting both flexible and `strictComposition: true` 422-enforced assembly).
2. **`server/assessments/` — AI Generation, Validation, Governance & Immutable Publication**
   - Owns central approved-textbook grounding, Gemini AI generation (`geminiAssessmentClient.ts`), academic & schema validation across all 11 canonical question types (`questionValidator.ts`), privacy-preserving cross-school uniqueness via anonymized hashes/simhash/vectors (`uniquenessEngine.ts`), per-school AI token/cost/concurrency quotas, durable checkpointed jobs with safe resumption, 11-point exam composition validation, separation-of-duties review/approval, immutable SHA-256 published snapshots, post-publication revisioning, printable papers/OMR sheets, and audited confidential marking schemes.
3. **`server/cbt/` — Secure Delivery, Live Invigilation, Staged Marking, Results & Appeals**
   - Owns snapshot-bound CBT exam scheduling, dual-control release approval, server-timed single-device candidate sessions, idempotent answer autosave, lockdown telemetry & violation thresholds, invigilator live controls (`pause_session`, `resume_session`, `extend_time`, `flag_malpractice`, `force_terminate`), deterministic objective/true-false/fill-in-the-gap auto-grading, rubric-based subjective marking, moderation with written justification, separation-of-duties results approval, controlled publication with SHA-256 publication checksums, student-only own-result retrieval, formal appeals/re-issuance, and append-only immutable score audit logs.

## 2. Canonical Question Types (11 Types)
`mcq`, `objective`, `true_false`, `fill_in_the_gap`, `short_answer`, `structured`, `theory`, `essay`, `practical`, `case_study`, `calculation`.

## 3. Core Lifecycle State Machines

### A. Generation Job Lifecycle
`queued` → `running` → (`validating` / `deduplicating`) → `completed` | `awaiting_review` | `recoverable` (on restart with `preserved_question_ids.length > 0`) | `failed` | `cancelled`.
- `POST /api/v1/assessments/jobs/:jobId/resume` resumes `recoverable`/`interrupted` jobs by generating only remaining items and preserving previously committed question IDs.

### B. Examination Paper & Snapshot Lifecycle
`draft` → `submitted` (or `under_review`) → `changes_requested` | `rejected` | `approved` (enforcing `approver !== creator` when separation of duties is enabled) → `published` (freezes immutable `PublishedExamSnapshotDto` with `snapshotSha256`).
- Post-publication edits never mutate the published snapshot; `POST /api/v1/assessments/exams/:examId/revisions` forks a new `draft` revision (`revisionNumber + 1`, `parentExamId`).

### C. Staged Examination Results & Appeals Lifecycle
`submitted` (CBT receipt) → `marked` (`markSubmission`) → `moderated` (`moderateSubmission`) → `approved` (`approveExamResults`, enforcing `approver !== marker`) → `published` (`publishApprovedResults`, computing SHA-256 checksum) → `under_appeal` (`submitResultAppeal`) → `reissued` (version bumped) or `published` (`resolveResultAppeal`).
- Every score transition appends a non-deletable, non-updatable record to `production.exam_result_score_audit_logs`.

## 4. Database Schema Additions (Migration `097`)
- Forward-only migration: `/src/db/migrations/097_examination_production_readiness_hardening.sql` (migrations `001`–`096` untouched).
- New tables:
  - `production.instance_assessment_ai_quotas`
  - `production.exam_result_records`
  - `production.exam_result_score_audit_logs` (protected by `BEFORE UPDATE OR DELETE` immutability trigger)
  - `production.exam_result_appeals`
- Hardened Forced RLS across all 22 examination & CBT tables requiring `production.verified_authorization_context_kind() = 'tenant'`.
