-- =============================================================================
-- Rollback for SCME Standalone Migration 007
-- Target Database: Dedicated SCME Cloud SQL database (`curriculum_scme`)
-- =============================================================================

DROP TABLE IF EXISTS control_plane.scme_school_payment_assertion_jti_replay;
DROP TABLE IF EXISTS control_plane.scme_school_payment_access_policies;

ALTER TABLE control_plane.scme_school_payment_webhook_secrets
  DROP CONSTRAINT IF EXISTS scme_school_payment_webhook_secrets_payload_guard,
  DROP COLUMN IF EXISTS secret_manager_version_ref,
  DROP COLUMN IF EXISTS secret_manager_resource_ref;

ALTER TABLE control_plane.scme_school_payment_credential_versions
  DROP CONSTRAINT IF EXISTS scme_school_payment_credential_versions_payload_guard,
  DROP COLUMN IF EXISTS secret_manager_version_ref,
  DROP COLUMN IF EXISTS secret_manager_resource_ref;

ALTER TABLE control_plane.scme_school_payment_credentials
  DROP COLUMN IF EXISTS scme_policy_ref,
  DROP COLUMN IF EXISTS secret_manager_version_ref,
  DROP COLUMN IF EXISTS secret_manager_resource_ref;
