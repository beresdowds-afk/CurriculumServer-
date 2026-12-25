-- 096_textbook_generator_integrity_hardening.sql
-- Migration 096: Textbook Generator Integrity, Immutability & Governance Hardening
-- Forward-only, additive, PostgreSQL 17 / Supabase compatible.
-- Preserves migrations 001-095 verbatim, Forced RLS, and strict central vs school-instance isolation.

CREATE SCHEMA IF NOT EXISTS central_textbooks;

-- =========================================================================
-- 1. MEDIA ASSET CHECKSUM VALIDATION & IMMUTABLE PUBLISHED ASSET PROTECTION
-- =========================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'central_tb_media_checksum_sha256_chk'
  ) THEN
    ALTER TABLE production.central_textbook_media_assets
      ADD CONSTRAINT central_tb_media_checksum_sha256_chk
      CHECK (checksum_sha256 ~ '^[0-9a-fA-F]{64}$');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'central_tb_media_bytes_size_chk'
  ) THEN
    ALTER TABLE production.central_textbook_media_assets
      ADD CONSTRAINT central_tb_media_bytes_size_chk
      CHECK (bytes_size >= 0);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION central_textbooks.prevent_immutable_media_asset_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF COALESCE(OLD.immutable_locked, false) = true THEN
      RAISE EXCEPTION 'Immutable published media asset % for textbook % cannot be deleted.', OLD.id, OLD.textbook_id;
    END IF;
    RETURN OLD;
  END IF;

  IF COALESCE(OLD.immutable_locked, false) = true THEN
    IF OLD.storage_provider IS DISTINCT FROM NEW.storage_provider
       OR OLD.storage_bucket IS DISTINCT FROM NEW.storage_bucket
       OR OLD.storage_key IS DISTINCT FROM NEW.storage_key
       OR OLD.checksum_sha256 IS DISTINCT FROM NEW.checksum_sha256
       OR OLD.bytes_size IS DISTINCT FROM NEW.bytes_size
       OR OLD.edition_version IS DISTINCT FROM NEW.edition_version
       OR COALESCE(NEW.immutable_locked, false) = false THEN
      RAISE EXCEPTION 'Immutable published media asset % for textbook % cannot be modified or unlocked.', OLD.id, OLD.textbook_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_immutable_media_asset_mutation
  ON production.central_textbook_media_assets;
CREATE TRIGGER trg_prevent_immutable_media_asset_mutation
  BEFORE UPDATE OR DELETE ON production.central_textbook_media_assets
  FOR EACH ROW
  EXECUTE FUNCTION central_textbooks.prevent_immutable_media_asset_mutation();

-- =========================================================================
-- 2. DURABLE JOB BOUNDS & TERMINAL STATE TRANSITION PROTECTION
-- =========================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'central_tb_jobs_attempt_bounds_chk'
  ) THEN
    ALTER TABLE production.central_textbook_generation_jobs
      ADD CONSTRAINT central_tb_jobs_attempt_bounds_chk
      CHECK (attempt_count >= 0 AND max_attempts >= 1 AND max_attempts <= 20);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION central_textbooks.prevent_terminal_job_regression()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.status IN ('completed', 'cancelled') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'Terminal textbook generation job % with status % cannot transition to %.', OLD.id, OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_terminal_job_regression
  ON production.central_textbook_generation_jobs;
CREATE TRIGGER trg_prevent_terminal_job_regression
  BEFORE UPDATE ON production.central_textbook_generation_jobs
  FOR EACH ROW
  EXECUTE FUNCTION central_textbooks.prevent_terminal_job_regression();

-- =========================================================================
-- 3. TEST-GENERATION PUBLICATION BLOCK & COVERAGE MANIFEST INVARIANTS
-- =========================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'central_tb_test_generation_never_published_chk'
  ) THEN
    ALTER TABLE production.central_textbooks
      ADD CONSTRAINT central_tb_test_generation_never_published_chk
      CHECK (NOT (COALESCE(is_test_generation, false) = true AND publication_status = 'published'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'central_tb_coverage_bounds_chk'
  ) THEN
    ALTER TABLE production.central_textbook_coverage_manifests
      ADD CONSTRAINT central_tb_coverage_bounds_chk
      CHECK (
        objectives_assigned_to_chapters >= 0
        AND objectives_addressed_by_sections >= 0
        AND objectives_verified >= 0
        AND objectives_partially_addressed >= 0
        AND objectives_missing >= 0
        AND coverage_percentage >= 0
        AND coverage_percentage <= 100
      );
  END IF;
END $$;

-- =========================================================================
-- 4. HARDEN TENANT PUBLISHED-ONLY READ RLS TO EXCLUDE TEST GENERATIONS
-- =========================================================================

DROP POLICY IF EXISTS central_textbooks_tenant_published_read ON production.central_textbooks;
CREATE POLICY central_textbooks_tenant_published_read ON production.central_textbooks
  FOR SELECT
  USING (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND publication_status = 'published'
      AND COALESCE(is_test_generation, false) = false
    )
  );

-- Fast index for whole-textbook / chapter QA lookups during publishing & governance review
CREATE INDEX IF NOT EXISTS central_textbooks_validation_textbook_mode_passed_idx
  ON central_textbooks.textbook_validation_reports (textbook_id, evaluation_mode, overall_passed, validated_at DESC);
