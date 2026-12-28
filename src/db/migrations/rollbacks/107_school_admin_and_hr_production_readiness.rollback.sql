-- Rollback for Migration 107: School Administration, School Identity & HR Management Production Readiness
DROP TRIGGER IF EXISTS staff_lifecycle_history_immutable_trg ON production.staff_lifecycle_history;
DROP FUNCTION IF EXISTS production.staff_lifecycle_history_immutable();
DROP TABLE IF EXISTS production.staff_lifecycle_history;

DROP INDEX IF EXISTS production.idx_hr_communication_logs_retry_queue;
ALTER TABLE production.hr_communication_logs
  DROP COLUMN IF EXISTS next_retry_at,
  DROP COLUMN IF EXISTS max_attempts;
