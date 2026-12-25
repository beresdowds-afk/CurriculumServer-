# Examination Ecosystem Operational Runbook (Deliverable F)

## 1. Forward-Only Database Migration Rollout (`097`)
1. Verify static migration integrity before deployment:
   ```bash
   npm run test:migrations:static
   ```
   Expected result: `count: 97`, `highestVersion: 97`, `supabaseCompatible: true`.
2. Confirm migrations `001`–`096` are untouched and checksum-consistent with `production.schema_migrations`.
3. Apply `097_examination_production_readiness_hardening.sql` via the standard migration runner during a low-traffic window. Because `097` is strictly additive and idempotent (`IF NOT EXISTS` / `CREATE OR REPLACE`), zero existing rows are dropped.
4. Post-apply PostgreSQL 17 verification checklist (run in staging before production cutover):
   - Confirm `relrowsecurity = true AND relforcerowsecurity = true` on all 22 examination & CBT tables.
   - Run a cross-tenant read/write test under two distinct verified tenant session contexts (`SET LOCAL app.current_tenant_id`).
   - Attempt `UPDATE`/`DELETE` on `production.exam_result_score_audit_logs` and verify PostgreSQL raises an immutability exception.

## 2. Per-School AI Quota & Cost Governance
- Quotas are configured per `(tenant_id, application_instance_id)` in `production.instance_assessment_ai_quotas`:
  - `daily_token_limit`, `monthly_token_limit`, `monthly_cost_cap_usd`, `max_concurrent_jobs`, `is_suspended`, `suspension_reason`.
- When a school hits its limit, generation fails closed before calling Gemini with HTTP `429` (`AI_QUOTA_EXCEEDED`).
- Emergency kill-switch: set `is_suspended = true` and `suspension_reason` for the affected school instance; existing published exams and CBT sessions remain completely unaffected.

## 3. Interrupted AI Generation Job Recovery & Resumption
- On service startup or periodic sweep, `recoverInterruptedJobs()` inspects stale in-flight jobs (`queued`, `running`, `validating`, `deduplicating` older than 15 minutes):
  - Jobs with `preserved_question_ids` > 0 transition to `recoverable`.
  - Jobs with 0 persisted questions transition to `failed` (`JOB_INTERRUPTED_ON_RESTART`).
- Staff resume a `recoverable` job via `POST /api/v1/assessments/jobs/:jobId/resume`. Already-persisted questions are retained without duplication and only remaining items are generated.

## 4. CBT Delivery Incident Response
- **Candidate Device Disconnect:** Candidate reconnects with the same device fingerprint; server resumes active session and restores autosaved answers (`resumed: true`).
- **Candidate Hardware Failure (New Device Needed):** Invigilator pauses session (`pause_session`), inspects incident logs, extends time (`extend_time`) if warranted, or terminates (`force_terminate`) with written audit reason.
- **Unreachable Gemini API:** CBT delivery, printable papers, marking schemes, question bank CRUD, and marking/results workflows continue uninterrupted because they have zero runtime dependency on Gemini.

## 5. Marking, Results Publication & Appeals Governance
1. Objective, True/False, and normalized Fill-in-the-Gap items auto-grade deterministically at CBT submission.
2. Examiners record rubric scores via `POST /api/v1/cbt/exams/:examId/submissions/:submissionId/mark`.
3. Moderators record adjustments with written justification via `POST /api/v1/cbt/results/:resultId/moderate`.
4. An independent approver (`approver !== marker`) approves results via `POST /api/v1/cbt/exams/:examId/results/approve`.
5. Authorized staff publish approved results via `POST /api/v1/cbt/exams/:examId/results/publish-approved`.
6. Post-publication score corrections are NEVER performed by direct DB edits; students/staff file a formal appeal (`POST /api/v1/cbt/results/:resultId/appeals`) and reviewers resolve it (`POST /api/v1/cbt/appeals/:appealId/resolve`), automatically incrementing `result_version`, recalculating checksum/grade, and appending to `exam_result_score_audit_logs`.
