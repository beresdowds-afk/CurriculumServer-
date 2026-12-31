-- ==============================================================================
-- Migration 111: CS-IIME Cloud Build Dispatch Metadata & Atomic State Transitions
-- ==============================================================================
-- Purpose (CS-IIME Stage 1):
--   1. Adds durable first-class Google Cloud Build execution metadata columns
--      to `control_plane.cs_iime_github_workflow_runs` without modifying
--      Migration 059 or breaking existing records/legacy consumers.
--   2. Persists Cloud Build operation name, build ID, log URL, target project,
--      region, trigger name, config file, Cloud-Build-native status, audit
--      correlation ID, calling service identity, execution platform, and
--      ambiguous submission tracking.
--   3. Extends the `status` CHECK constraint additively to allow
--      `CLOUD_BUILD_APPROVAL_PENDING` alongside existing Migration 059 states.
--   4. Adds supporting indexes for Cloud Build metadata lookup and atomic
--      conditional claim/state transitions.
--
-- Non-destructive & forward-only.
-- DO NOT run directly from application code; apply strictly via governed
-- migration pipeline (`server/db/migrations.ts`).
--
-- Rollback / Recovery Strategy (non-destructive, preserves all rows):
--   DROP INDEX IF EXISTS control_plane.idx_cs_iime_github_runs_cb_operation;
--   DROP INDEX IF EXISTS control_plane.idx_cs_iime_github_runs_cb_build_id;
--   DROP INDEX IF EXISTS control_plane.idx_cs_iime_github_runs_audit_corr;
--   DROP INDEX IF EXISTS control_plane.idx_cs_iime_github_runs_status_unclaimed;
--   -- Additive nullable/defaulted columns may remain safely in place without data loss.
-- ==============================================================================

-- 1. Add first-class Google Cloud Build metadata columns to durable dispatch ledger
ALTER TABLE control_plane.cs_iime_github_workflow_runs
  ADD COLUMN IF NOT EXISTS execution_platform TEXT NOT NULL DEFAULT 'GOOGLE_CLOUD_BUILD',
  ADD COLUMN IF NOT EXISTS cloud_build_project_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS cloud_build_region TEXT NULL,
  ADD COLUMN IF NOT EXISTS cloud_build_trigger_name TEXT NULL,
  ADD COLUMN IF NOT EXISTS cloud_build_config_file TEXT NULL,
  ADD COLUMN IF NOT EXISTS cloud_build_operation_name TEXT NULL,
  ADD COLUMN IF NOT EXISTS cloud_build_build_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS cloud_build_log_url TEXT NULL,
  ADD COLUMN IF NOT EXISTS cloud_build_status TEXT NULL,
  ADD COLUMN IF NOT EXISTS audit_correlation_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS calling_service_identity TEXT NULL,
  ADD COLUMN IF NOT EXISTS submission_ambiguous BOOLEAN NOT NULL DEFAULT FALSE;

-- 2. Additively extend `status` CHECK constraint to include CLOUD_BUILD_APPROVAL_PENDING
--    while retaining full backward compatibility with all Migration 059 states.
DO $$
DECLARE
  c_name TEXT;
BEGIN
  FOR c_name IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'control_plane'
      AND rel.relname = 'cs_iime_github_workflow_runs'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%status%'
      AND pg_get_constraintdef(con.oid) ILIKE '%DISPATCH_PENDING%'
  LOOP
    EXECUTE format('ALTER TABLE control_plane.cs_iime_github_workflow_runs DROP CONSTRAINT IF EXISTS %I', c_name);
  END LOOP;
END;
$$;

ALTER TABLE control_plane.cs_iime_github_workflow_runs
  ADD CONSTRAINT cs_iime_github_workflow_runs_status_check
  CHECK (status IN (
    'DISPATCH_PENDING',
    'GITHUB_APPROVAL_PENDING',
    'CLOUD_BUILD_APPROVAL_PENDING',
    'READY_TO_EXECUTE',
    'EXECUTING',
    'VERIFYING',
    'COMPLETED',
    'FAILED',
    'EXPIRED',
    'REJECTED',
    'MANUAL_RECOVERY_REQUIRED'
  ));

-- 3. Indexes for Cloud Build metadata reconciliation and atomic single-use claim lookups
CREATE INDEX IF NOT EXISTS idx_cs_iime_github_runs_cb_operation
  ON control_plane.cs_iime_github_workflow_runs (cloud_build_operation_name)
  WHERE cloud_build_operation_name IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cs_iime_github_runs_cb_build_id
  ON control_plane.cs_iime_github_workflow_runs (cloud_build_build_id)
  WHERE cloud_build_build_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cs_iime_github_runs_audit_corr
  ON control_plane.cs_iime_github_workflow_runs (audit_correlation_id)
  WHERE audit_correlation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cs_iime_github_runs_status_unclaimed
  ON control_plane.cs_iime_github_workflow_runs (dispatch_id, status)
  WHERE claimed_by_run_id IS NULL;
