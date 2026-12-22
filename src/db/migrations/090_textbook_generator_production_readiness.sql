-- 090_textbook_generator_production_readiness.sql
-- Migration 090: Textbook Generator Production Readiness Remediation
-- Forward-only, additive, PostgreSQL 17 / Supabase compatible.
-- Preserves migrations 001-089, Forced RLS, and strict central vs school-instance isolation.

CREATE SCHEMA IF NOT EXISTS central_textbooks;

-- =========================================================================
-- 1. DURABLE BACKGROUND JOB EXECUTION (Leasing, Heartbeat, Retry, Dead-Letter)
-- =========================================================================

ALTER TABLE production.central_textbook_generation_jobs
  ADD COLUMN IF NOT EXISTS worker_id TEXT,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS dead_lettered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS failure_class TEXT,
  ADD COLUMN IF NOT EXISTS cancellation_requested BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS provenance_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS telemetry_metrics JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
DECLARE
  con_name TEXT;
BEGIN
  FOR con_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class rel ON rel.oid = c.conrelid
    JOIN pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'production'
      AND rel.relname = 'central_textbook_generation_jobs'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE production.central_textbook_generation_jobs DROP CONSTRAINT %I', con_name);
  END LOOP;
END $$;

ALTER TABLE production.central_textbook_generation_jobs
  ADD CONSTRAINT central_textbook_generation_jobs_status_check
  CHECK (status IN (
    'queued', 'running', 'paused_for_recovery', 'completed', 'failed', 'cancelled', 'dead_lettered'
  ));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'central_textbook_generation_jobs_failure_class_chk'
  ) THEN
    ALTER TABLE production.central_textbook_generation_jobs
      ADD CONSTRAINT central_textbook_generation_jobs_failure_class_chk
      CHECK (
        failure_class IS NULL
        OR failure_class IN ('transient', 'rate_limit', 'timeout', 'validation', 'permanent', 'cancelled')
      );
  END IF;
END $$;

-- Fast worker claim index for FOR UPDATE SKIP LOCKED polling & lease reclamation
CREATE INDEX IF NOT EXISTS central_tb_jobs_claimable_idx
  ON production.central_textbook_generation_jobs (status, next_retry_at, lease_expires_at, created_at ASC)
  WHERE status IN ('queued', 'running', 'paused_for_recovery');

-- Prevent duplicate active generation jobs targeting the same textbook concurrently
CREATE UNIQUE INDEX IF NOT EXISTS central_tb_jobs_active_textbook_uq
  ON production.central_textbook_generation_jobs (textbook_id, job_type)
  WHERE textbook_id IS NOT NULL
    AND status IN ('queued', 'running')
    AND job_type IN ('full_textbook', 'outline');

-- =========================================================================
-- 2. CURRICULUM MAPPING & CITATION DEDUPLICATION / REFERENTIAL INTEGRITY
-- =========================================================================

-- Safely remove any duplicate objective mapping rows before enforcing uniqueness
DELETE FROM production.central_textbook_objective_mappings a
USING production.central_textbook_objective_mappings b
WHERE a.ctid < b.ctid
  AND a.textbook_id = b.textbook_id
  AND a.chapter_id = b.chapter_id
  AND COALESCE(a.section_id, '') = COALESCE(b.section_id, '')
  AND a.learning_objective_id = b.learning_objective_id;

CREATE UNIQUE INDEX IF NOT EXISTS central_tb_obj_mappings_unique_idx
  ON production.central_textbook_objective_mappings (
    textbook_id,
    chapter_id,
    COALESCE(section_id, ''),
    learning_objective_id
  );

-- Safely remove any duplicate citations per textbook+chapter+key before enforcing uniqueness
DELETE FROM production.central_textbook_citations a
USING production.central_textbook_citations b
WHERE a.ctid < b.ctid
  AND a.textbook_id = b.textbook_id
  AND COALESCE(a.chapter_id, '') = COALESCE(b.chapter_id, '')
  AND a.citation_key = b.citation_key;

CREATE UNIQUE INDEX IF NOT EXISTS central_tb_citations_unique_idx
  ON production.central_textbook_citations (
    textbook_id,
    COALESCE(chapter_id, ''),
    citation_key
  );

-- =========================================================================
-- 3. COVERAGE MANIFEST GRANULARITY (Outline vs Section vs Verified Coverage)
-- =========================================================================

ALTER TABLE production.central_textbook_coverage_manifests
  ADD COLUMN IF NOT EXISTS objectives_assigned_to_chapters INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS objectives_addressed_by_sections INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS objectives_verified INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS objectives_partially_addressed INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS objectives_missing INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS coverage_breakdown JSONB NOT NULL DEFAULT '{}'::jsonb;

-- =========================================================================
-- 4. IMMUTABLE PUBLISHED VERSION SNAPSHOTS & OVERWRITE PROTECTION
-- =========================================================================

ALTER TABLE production.central_textbook_versions
  ADD COLUMN IF NOT EXISTS snapshot_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS immutability_locked BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS supersedes_version_id UUID REFERENCES production.central_textbook_versions(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION central_textbooks.prevent_published_version_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.publication_status = 'published' OR COALESCE(OLD.immutability_locked, false) = true THEN
      RAISE EXCEPTION 'Published textbook version % for textbook % is immutable and cannot be deleted.', OLD.version_number, OLD.textbook_id;
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.publication_status = 'published' OR COALESCE(OLD.immutability_locked, false) = true THEN
    IF OLD.version_number <> NEW.version_number
       OR OLD.curriculum_version_id <> NEW.curriculum_version_id
       OR OLD.snapshot_checksum IS DISTINCT FROM NEW.snapshot_checksum
       OR OLD.snapshot_payload IS DISTINCT FROM NEW.snapshot_payload
       OR OLD.published_at IS DISTINCT FROM NEW.published_at
       OR OLD.created_by <> NEW.created_by THEN
      RAISE EXCEPTION 'Published textbook version % for textbook % is immutable; create a new edition version instead.', OLD.version_number, OLD.textbook_id;
    END IF;
    IF NEW.publication_status NOT IN ('published', 'superseded', 'archived') THEN
      RAISE EXCEPTION 'Published textbook version % cannot revert to status %.', OLD.version_number, NEW.publication_status;
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_published_version_mutation
  ON production.central_textbook_versions;
CREATE TRIGGER trg_prevent_published_version_mutation
  BEFORE UPDATE OR DELETE ON production.central_textbook_versions
  FOR EACH ROW
  EXECUTE FUNCTION central_textbooks.prevent_published_version_mutation();

-- =========================================================================
-- 5. QA EVALUATION MODE (Chapter-Level vs Whole-Textbook QA)
-- =========================================================================

ALTER TABLE central_textbooks.textbook_validation_reports
  ADD COLUMN IF NOT EXISTS evaluation_mode TEXT NOT NULL DEFAULT 'whole_textbook',
  ADD COLUMN IF NOT EXISTS target_chapter_id TEXT REFERENCES production.central_textbook_chapters(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'central_textbooks_validation_eval_mode_chk'
  ) THEN
    ALTER TABLE central_textbooks.textbook_validation_reports
      ADD CONSTRAINT central_textbooks_validation_eval_mode_chk
      CHECK (evaluation_mode IN ('chapter', 'whole_textbook'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS central_textbooks_validation_mode_idx
  ON central_textbooks.textbook_validation_reports (textbook_id, evaluation_mode, validated_at DESC);

-- =========================================================================
-- 6. CENTRAL STORAGE IMMUTABILITY & AUDIT TRAIL
-- =========================================================================

ALTER TABLE production.central_textbook_media_assets
  ADD COLUMN IF NOT EXISTS edition_version TEXT,
  ADD COLUMN IF NOT EXISTS immutable_locked BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS upload_status TEXT NOT NULL DEFAULT 'verified',
  ADD COLUMN IF NOT EXISTS storage_bucket TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'central_tb_media_upload_status_chk'
  ) THEN
    ALTER TABLE production.central_textbook_media_assets
      ADD CONSTRAINT central_tb_media_upload_status_chk
      CHECK (upload_status IN ('pending', 'verified', 'failed', 'deleted'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS central_textbooks.textbook_storage_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  textbook_id TEXT REFERENCES production.central_textbooks(id) ON DELETE SET NULL,
  media_asset_id UUID REFERENCES production.central_textbook_media_assets(id) ON DELETE SET NULL,
  storage_provider TEXT NOT NULL,
  storage_bucket TEXT,
  storage_key TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('write', 'read', 'delete', 'signed_url', 'integrity_check', 'publish_lock')),
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure')),
  checksum_sha256 TEXT,
  bytes_size BIGINT,
  actor TEXT NOT NULL,
  error_code TEXT,
  correlation_id TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS central_tb_storage_audit_idx
  ON central_textbooks.textbook_storage_audit_logs (textbook_id, recorded_at DESC);

-- =========================================================================
-- 7. OPERATIONAL TELEMETRY & OBSERVABILITY EVENTS
-- =========================================================================

CREATE TABLE IF NOT EXISTS central_textbooks.textbook_operational_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_category TEXT NOT NULL CHECK (
    event_category IN ('generation', 'worker', 'ai_gateway', 'qa', 'editorial', 'publishing', 'storage', 'distribution')
  ),
  event_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('started', 'succeeded', 'failed', 'retried', 'dead_lettered', 'cancelled', 'blocked')),
  correlation_id TEXT,
  job_id UUID REFERENCES production.central_textbook_generation_jobs(id) ON DELETE SET NULL,
  textbook_id TEXT REFERENCES production.central_textbooks(id) ON DELETE SET NULL,
  chapter_id TEXT REFERENCES production.central_textbook_chapters(id) ON DELETE SET NULL,
  provider_id TEXT,
  model_id TEXT,
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  prompt_tokens INTEGER CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  estimated_cost_usd NUMERIC(12,6) CHECK (estimated_cost_usd IS NULL OR estimated_cost_usd >= 0),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS central_tb_ops_events_idx
  ON central_textbooks.textbook_operational_events (event_category, status, recorded_at DESC);

CREATE INDEX IF NOT EXISTS central_tb_ops_events_job_idx
  ON central_textbooks.textbook_operational_events (job_id, recorded_at DESC)
  WHERE job_id IS NOT NULL;

-- =========================================================================
-- 8. FORCED ROW-LEVEL SECURITY ON ALL NEW TABLES (Control-Plane Exclusive)
-- =========================================================================

DO $$
DECLARE
  tbl TEXT;
  new_tables TEXT[] := ARRAY[
    'central_textbooks.textbook_storage_audit_logs',
    'central_textbooks.textbook_operational_events'
  ];
BEGIN
  FOREACH tbl IN ARRAY new_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS textbook_ops_control_plane_all ON %s', tbl);
    EXECUTE format('CREATE POLICY textbook_ops_control_plane_all ON %s
      FOR ALL
      USING (production.is_verified_control_plane_context())
      WITH CHECK (production.is_verified_control_plane_context())', tbl);
  END LOOP;
END $$;
