-- =============================================================================
-- Rollback for SCME Standalone Migration 006 (Manual Break-Glass Only)
-- =============================================================================
-- WARNING: Executing this rollback removes school payment-provider credential
-- metadata, encrypted versions, webhook secrets, and audit history from the
-- dedicated SCME Cloud SQL database. Only run under approved break-glass change
-- control before any production school payment credentials are installed.
-- =============================================================================

DROP TABLE IF EXISTS control_plane.scme_school_payment_credential_audit;
DROP TABLE IF EXISTS control_plane.scme_school_payment_webhook_secrets;
DROP TABLE IF EXISTS control_plane.scme_school_payment_credential_versions;
DROP TABLE IF EXISTS control_plane.scme_school_payment_credentials;
DROP FUNCTION IF EXISTS control_plane.prevent_scme_school_payment_scope_change();
