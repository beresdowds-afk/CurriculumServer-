-- 115_nerdc_production_execution_durable_tasks.sql
-- Forward-only additive migration adding durable PostgreSQL persistence for
-- bounded NERDC production execution tasks (Cloud Scheduler -> Cloud Tasks ->
-- Worker lease/retry/dead-letter state), linked to the authoritative
-- Migration 091 central_curriculum acquisition tables.
--
-- Non-destructive; preserves all 001–114 schemas, constraints, and data.
-- PostgreSQL 17 / Supabase compatible (no superuser commands, no nested BEGIN;).
-- Control-plane central Supabase database only (never provisioned in school DBs).

CREATE SCHEMA IF NOT EXISTS central_curriculum;

CREATE TABLE IF NOT EXISTS central_curriculum.curriculum_acquisition_tasks (
  task_id TEXT PRIMARY KEY CHECK (length(trim(task_id)) BETWEEN 2 AND 140),
  idempotency_key TEXT NOT NULL UNIQUE CHECK (length(trim(idempotency_key)) BETWEEN 3 AND 260),
  cycle_year INTEGER NOT NULL CHECK (cycle_year BETWEEN 2020 AND 2100),
  job_id TEXT NOT NULL REFERENCES central_curriculum.curriculum_acquisition_jobs(job_id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES central_curriculum.curriculum_source_registry(source_id) ON DELETE RESTRICT,
  official_url TEXT NOT NULL CHECK (length(trim(official_url)) BETWEEN 8 AND 1200),
  cloud_task_name TEXT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'leased', 'succeeded', 'retry_scheduled', 'dead_letter')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 20),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  last_error TEXT,
  acquired_document_id TEXT REFERENCES central_curriculum.curriculum_acquired_documents(id) ON DELETE SET NULL,
  extracted_artifact_id TEXT REFERENCES central_curriculum.curriculum_extracted_artifacts(id) ON DELETE SET NULL,
  document_sha256 TEXT CHECK (document_sha256 IS NULL OR document_sha256 ~ '^[0-9a-f]{64}$'),
  changes_detected_count INTEGER NOT NULL DEFAULT 0 CHECK (changes_detected_count >= 0),
  editorial_review_required BOOLEAN NOT NULL DEFAULT true CHECK (editorial_review_required = true),
  auto_publish_blocked BOOLEAN NOT NULL DEFAULT true CHECK (auto_publish_blocked = true),
  dead_lettered_at TIMESTAMPTZ,
  recovered_by TEXT,
  recovered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS central_curriculum_acq_tasks_job_idx
  ON central_curriculum.curriculum_acquisition_tasks (job_id, status, created_at ASC);

CREATE INDEX IF NOT EXISTS central_curriculum_acq_tasks_schedule_idx
  ON central_curriculum.curriculum_acquisition_tasks (status, next_attempt_at ASC);

CREATE INDEX IF NOT EXISTS central_curriculum_acq_tasks_lease_idx
  ON central_curriculum.curriculum_acquisition_tasks (lease_owner, lease_expires_at)
  WHERE lease_owner IS NOT NULL;

CREATE INDEX IF NOT EXISTS central_curriculum_acq_tasks_cycle_source_idx
  ON central_curriculum.curriculum_acquisition_tasks (cycle_year, source_id);

REVOKE ALL ON TABLE central_curriculum.curriculum_acquisition_tasks FROM PUBLIC;

ALTER TABLE central_curriculum.curriculum_acquisition_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE central_curriculum.curriculum_acquisition_tasks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS central_curriculum_admin_only_all
  ON central_curriculum.curriculum_acquisition_tasks;

CREATE POLICY central_curriculum_admin_only_all
  ON central_curriculum.curriculum_acquisition_tasks
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());
