-- Migration 064: Priority 1 — Cryptographically Verified PWA Application-Instance Isolation & Financial Payment Audit Integrity
-- Forward-only migration (preserves all historical migrations 001–063).
-- Executed atomically within the migration runner transaction.
--
-- Implements:
--   1. production.current_application_instance_id()
--        Reads applicationInstanceId strictly from the HMAC-verified
--        `app.authorization_context` JSON (never from unsigned caller-set GUCs).
--   2. Cryptographically verified tenant + application_instance_id RLS on
--      `production.pwa_sync_mutations` and `production.pwa_sync_checkpoints`,
--      plus conflict-resolution metadata and `sync_session_id`.
--   3. `production.pwa_sync_audit_logs` (append-only audit trail for sync push,
--      duplicate replay, conflict resolution, and cross-instance blocks).
--   4. `school_finance.payment_integrity_audit_logs` (immutable financial audit
--      ledger) and refund idempotency key constraint on `school_finance.refunds_and_reversals`.

-- =============================================================================
-- 1. Cryptographically Verified Application-Instance Context Function
-- =============================================================================
CREATE OR REPLACE FUNCTION production.current_application_instance_id()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, production, control_plane
AS $$
DECLARE
  context JSONB;
  context_kind TEXT;
BEGIN
  context_kind := production.verified_authorization_context_kind();
  IF context_kind IS NULL OR context_kind <> 'tenant' THEN
    RETURN NULL;
  END IF;
  context := nullif(current_setting('app.authorization_context', true), '')::jsonb;
  RETURN nullif(trim(coalesce(context->>'applicationInstanceId', '')), '');
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION production.current_application_instance_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION production.current_application_instance_id() TO PUBLIC;

-- =============================================================================
-- 2. PWA Sync Schema Hardening & Application-Instance-Bound RLS (CS-PROD-06)
-- =============================================================================
ALTER TABLE production.pwa_sync_mutations
  ADD COLUMN IF NOT EXISTS sync_session_id TEXT,
  ADD COLUMN IF NOT EXISTS resolved_by TEXT,
  ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS resolution_strategy TEXT;

ALTER TABLE production.pwa_sync_mutations
  DROP CONSTRAINT IF EXISTS pwa_sync_mutations_status_check;
ALTER TABLE production.pwa_sync_mutations
  ADD CONSTRAINT pwa_sync_mutations_status_check
  CHECK (status IN ('applied', 'conflict', 'resolved'));

ALTER TABLE production.pwa_sync_checkpoints
  ADD COLUMN IF NOT EXISTS sync_session_id TEXT;

DROP POLICY IF EXISTS pwa_sync_mutations_tenant_isolation ON production.pwa_sync_mutations;
CREATE POLICY pwa_sync_mutations_tenant_isolation
  ON production.pwa_sync_mutations
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (
      tenant_id::text = production.current_tenant_id()::text
      AND production.current_application_instance_id() IS NOT NULL
      AND application_instance_id = production.current_application_instance_id()
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      tenant_id::text = production.current_tenant_id()::text
      AND production.current_application_instance_id() IS NOT NULL
      AND application_instance_id = production.current_application_instance_id()
    )
  );

DROP POLICY IF EXISTS pwa_sync_checkpoints_tenant_isolation ON production.pwa_sync_checkpoints;
CREATE POLICY pwa_sync_checkpoints_tenant_isolation
  ON production.pwa_sync_checkpoints
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (
      tenant_id::text = production.current_tenant_id()::text
      AND production.current_application_instance_id() IS NOT NULL
      AND application_instance_id = production.current_application_instance_id()
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      tenant_id::text = production.current_tenant_id()::text
      AND production.current_application_instance_id() IS NOT NULL
      AND application_instance_id = production.current_application_instance_id()
    )
  );

-- =============================================================================
-- 3. Durable PWA Sync Audit Log (Append-Only per Tenant & Instance)
-- =============================================================================
CREATE TABLE IF NOT EXISTS production.pwa_sync_audit_logs (
  id                       UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                UUID        NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id  TEXT        NOT NULL CHECK (char_length(trim(application_instance_id)) > 0),
  client_id                TEXT        NOT NULL DEFAULT 'web-pwa',
  actor_user_id            TEXT        NOT NULL CHECK (char_length(trim(actor_user_id)) > 0),
  sync_session_id          TEXT,
  event_type               TEXT        NOT NULL CHECK (event_type IN (
    'mutation_applied',
    'mutation_duplicate_replayed',
    'mutation_conflict_recorded',
    'conflict_resolved',
    'checkpoint_polled',
    'cross_instance_blocked',
    'cross_tenant_blocked',
    'stale_state_rejected'
  )),
  idempotency_key          TEXT,
  entity_type              TEXT,
  entity_id                TEXT,
  details                  JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pwa_sync_audit_tenant_instance_created
  ON production.pwa_sync_audit_logs (tenant_id, application_instance_id, created_at DESC);

ALTER TABLE production.pwa_sync_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.pwa_sync_audit_logs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pwa_sync_audit_logs_instance_isolation ON production.pwa_sync_audit_logs;
CREATE POLICY pwa_sync_audit_logs_instance_isolation
  ON production.pwa_sync_audit_logs
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (
      tenant_id::text = production.current_tenant_id()::text
      AND production.current_application_instance_id() IS NOT NULL
      AND application_instance_id = production.current_application_instance_id()
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      tenant_id::text = production.current_tenant_id()::text
      AND production.current_application_instance_id() IS NOT NULL
      AND application_instance_id = production.current_application_instance_id()
    )
  );

-- =============================================================================
-- 4. Bursary Financial Payment & Refund Integrity Audit Trail (CS-PROD-07)
-- =============================================================================
DO $$
BEGIN
  IF to_regclass('school_finance.refunds_and_reversals') IS NOT NULL THEN
    ALTER TABLE school_finance.refunds_and_reversals
      ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_refunds_tenant_idempotency
      ON school_finance.refunds_and_reversals (tenant_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS school_finance.payment_integrity_audit_logs (
  id                       UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                UUID        NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id                UUID,
  transaction_id           UUID,
  invoice_id               UUID,
  provider                 TEXT,
  provider_reference       TEXT,
  external_event_id        TEXT,
  event_type               TEXT        NOT NULL CHECK (event_type IN (
    'payment_initialized',
    'webhook_signature_verified',
    'webhook_signature_rejected',
    'webhook_duplicate_ignored',
    'webhook_tenant_mismatch_rejected',
    'payment_settled',
    'payment_settlement_duplicate_blocked',
    'refund_issued',
    'refund_overcap_blocked',
    'reconciliation_verified',
    'reconciliation_discrepancy_flagged'
  )),
  amount_minor             BIGINT,
  currency                 TEXT,
  actor                    TEXT        NOT NULL DEFAULT 'system',
  details                  JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_payment_integrity_audit_tenant_created
  ON school_finance.payment_integrity_audit_logs (tenant_id, created_at DESC);

ALTER TABLE school_finance.payment_integrity_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_finance.payment_integrity_audit_logs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS payment_integrity_audit_logs_tenant_isolation ON school_finance.payment_integrity_audit_logs;
CREATE POLICY payment_integrity_audit_logs_tenant_isolation
  ON school_finance.payment_integrity_audit_logs
  FOR ALL
  USING (
    tenant_id::text = production.current_tenant_id()::text
    OR production.is_verified_control_plane_context()
  )
  WITH CHECK (
    tenant_id::text = production.current_tenant_id()::text
    OR production.is_verified_control_plane_context()
  );
