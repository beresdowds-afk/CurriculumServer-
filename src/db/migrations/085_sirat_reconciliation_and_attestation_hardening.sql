-- =============================================================================
-- Migration 085: SIRAT v1.0.0 Reconciliation, Membership States, Attestation &
--                First-Administrator Onboarding Hardening
-- Forward-only, non-destructive, idempotent SQL migration.
--
-- Purpose:
--   1. Align production.memberships.status CHECK constraint with the full SIRAT
--      membership lifecycle: invited -> pending_verification -> active ->
--      suspended / revoked (while authorization continues to require active).
--   2. Record Central IAM cryptographic ownership attestation linkage and
--      revocation metadata on production.central_iam_verifications (preserving
--      CHECK (requires_local_login = true)).
--   3. Track first-administrator onboarding completion and SIRAT activation
--      readiness evidence on production.school_auth_configurations.
--   4. Record auditable unlinking metadata on production.user_external_identities.
--   5. Add indexes on production.session_refresh_tokens for atomic revocation
--      on logout, suspension, membership revocation, and role changes.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Widen production.memberships.status CHECK constraint safely & idempotently
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_constraint TEXT;
BEGIN
  FOR v_constraint IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'production'
      AND t.relname = 'memberships'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
      AND pg_get_constraintdef(c.oid) NOT ILIKE '%pending_verification%'
  LOOP
    EXECUTE format('ALTER TABLE production.memberships DROP CONSTRAINT %I', v_constraint);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'production'
      AND t.relname = 'memberships'
      AND c.conname = 'production_memberships_sirat_status_chk'
  ) THEN
    ALTER TABLE production.memberships
      ADD CONSTRAINT production_memberships_sirat_status_chk
      CHECK (status IN ('invited', 'pending_verification', 'active', 'suspended', 'revoked'));
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2. Extend production.central_iam_verifications with attestation linkage
-- -----------------------------------------------------------------------------
ALTER TABLE production.central_iam_verifications
  ADD COLUMN IF NOT EXISTS assertion_id UUID,
  ADD COLUMN IF NOT EXISTS ownership_record_id UUID,
  ADD COLUMN IF NOT EXISTS ownership_record_version INTEGER,
  ADD COLUMN IF NOT EXISTS attestation_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revoked_reason TEXT;

CREATE INDEX IF NOT EXISTS sirat_central_iam_verifications_assertion_idx
  ON production.central_iam_verifications (tenant_id, application_instance_id, assertion_id)
  WHERE assertion_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 3. Track first-administrator onboarding & readiness evidence on SIRAT config
-- -----------------------------------------------------------------------------
ALTER TABLE production.school_auth_configurations
  ADD COLUMN IF NOT EXISTS first_admin_onboarded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS first_admin_user_id UUID REFERENCES production.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS first_admin_verification_id UUID,
  ADD COLUMN IF NOT EXISTS activation_readiness_verified_at TIMESTAMPTZ;

-- -----------------------------------------------------------------------------
-- 4. Auditable unlink metadata on production.user_external_identities
-- -----------------------------------------------------------------------------
ALTER TABLE production.user_external_identities
  ADD COLUMN IF NOT EXISTS unlinked_by_user_id UUID REFERENCES production.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS unlink_reason TEXT;

-- -----------------------------------------------------------------------------
-- 5. Atomic refresh-token revocation indexes for logout & lifecycle transitions
-- -----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS sirat_refresh_tokens_session_active_idx
  ON production.session_refresh_tokens (tenant_id, session_id)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS sirat_refresh_tokens_user_active_idx
  ON production.session_refresh_tokens (tenant_id, user_id)
  WHERE revoked_at IS NULL;

-- -----------------------------------------------------------------------------
-- 6. Instance-scoped invitation lookup index
-- -----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS sirat_member_invitations_instance_idx
  ON production.member_invitations (tenant_id, application_instance_id, status)
  WHERE application_instance_id IS NOT NULL;
