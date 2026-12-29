-- =============================================================================
-- Migration 109: Durable School Payment Provider Runtime Store & F11 Feature
-- Provisioning Governance (Central / Shared Platform PostgreSQL Database)
-- =============================================================================
-- Target Database: Central / shared platform PostgreSQL database (and
-- standalone school tenant databases when explicitly approved).
-- NOT targeted at the dedicated SCME Cloud SQL database (`curriculum_scme`),
-- which uses `src/db/scme-migrations/001..007`.
--
-- Architecture & Isolation Invariants:
--   * Stores ONLY non-secret school-instance provisioning state, runtime job
--     idempotency records, execution locks, payment transaction verification
--     snapshots, reconciliation checkpoints, and immutable operational audit
--     events under the `school_finance` schema.
--   * Strictly separated from Curriculum Server platform billing (`billing.*`).
--   * ZERO plaintext payment secrets or Secret Manager payloads stored here;
--     SCME + Google Secret Manager remain the sole credential authority.
--   * Default school instances use this shared PostgreSQL schema with ENABLE +
--     FORCE ROW LEVEL SECURITY — no dedicated Cloud SQL database per school is
--     required for this feature.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS school_finance;

-- 1. Durable School-Instance Payment Capability Provisioning & Runtime Binding Registry
CREATE TABLE IF NOT EXISTS school_finance.payment_runtime_provisioning (
  id                              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                       UUID NOT NULL,
  school_id                       UUID NOT NULL,
  school_instance_id              TEXT NOT NULL CHECK (char_length(trim(school_instance_id)) > 0),
  deployment_environment          TEXT NOT NULL CHECK (deployment_environment IN ('development', 'staging', 'production')),
  provider_environment            TEXT NOT NULL CHECK (provider_environment IN ('sandbox', 'live')),
  requested_feature               TEXT NOT NULL DEFAULT 'school_finance' CHECK (requested_feature = 'school_finance'),
  requested_capability            TEXT NOT NULL DEFAULT 'school_payment_provider_management'
                                    CHECK (requested_capability = 'school_payment_provider_management'),
  feature_version                 TEXT NOT NULL CHECK (char_length(trim(feature_version)) > 0),
  feature_installation_state      TEXT NOT NULL CHECK (feature_installation_state IN (
    'not_installed', 'installed', 'active', 'suspended', 'deprovisioned'
  )),
  billing_gate_satisfied          BOOLEAN NOT NULL DEFAULT true,
  scme_ownership_ref              TEXT NOT NULL CHECK (char_length(trim(scme_ownership_ref)) > 0),
  scme_policy_ref                 TEXT NOT NULL CHECK (char_length(trim(scme_policy_ref)) > 0),
  scme_binding_id                 TEXT NOT NULL CHECK (char_length(trim(scme_binding_id)) > 0),
  project_id                      TEXT NOT NULL CHECK (char_length(trim(project_id)) > 0),
  runtime_service_account_email   TEXT NOT NULL CHECK (char_length(trim(runtime_service_account_email)) > 0),
  runtime_job_ref                 TEXT NOT NULL CHECK (char_length(trim(runtime_job_ref)) > 0),
  allowed_providers               TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
  allowed_operations              TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
  financial_approval_state_jsonb  JSONB NOT NULL DEFAULT '{}'::jsonb,
  operation_id                    TEXT NOT NULL,
  idempotency_key                 TEXT NOT NULL,
  correlation_id                  TEXT NOT NULL,
  provisioned_by                  TEXT NOT NULL,
  created_at                      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, school_instance_id, provider_environment),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_sf_pay_rt_prov_tenant_school
  ON school_finance.payment_runtime_provisioning (tenant_id, school_id, feature_installation_state);

-- 2. Durable Runtime Job Idempotency Ledger
CREATE TABLE IF NOT EXISTS school_finance.payment_runtime_idempotency (
  tenant_id           UUID NOT NULL,
  idempotency_key     TEXT NOT NULL,
  school_id           UUID NOT NULL,
  school_instance_id  TEXT NOT NULL,
  provider            TEXT NOT NULL CHECK (provider IN ('paystack', 'flutterwave', 'opay', 'interswitch', 'bank_transfer')),
  operation           TEXT NOT NULL CHECK (operation IN (
    'verify_transaction',
    'sync_payment_status',
    'retry_failed_payment',
    'verify_settlement',
    'reconcile_transactions',
    'provider_health_check'
  )),
  payment_reference   TEXT,
  result_jsonb        JSONB NOT NULL,
  recorded_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, idempotency_key)
);

-- 3. Durable Distributed Execution Locks (Prevents Concurrent Duplicate Verification / Retry)
CREATE TABLE IF NOT EXISTS school_finance.payment_runtime_locks (
  tenant_id           UUID NOT NULL,
  lock_key            TEXT NOT NULL,
  owner_id            TEXT NOT NULL,
  expires_at          TIMESTAMPTZ NOT NULL,
  acquired_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, lock_key)
);

CREATE INDEX IF NOT EXISTS idx_sf_pay_rt_locks_expires
  ON school_finance.payment_runtime_locks (expires_at);

-- 4. School-Scoped Payment Transaction Verification & Reconciliation Snapshots
CREATE TABLE IF NOT EXISTS school_finance.payment_runtime_transactions (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID NOT NULL,
  school_id               UUID NOT NULL,
  school_instance_id      TEXT NOT NULL,
  transaction_id          TEXT NOT NULL,
  payment_reference       TEXT NOT NULL,
  provider                TEXT NOT NULL CHECK (provider IN ('paystack', 'flutterwave', 'opay', 'interswitch', 'bank_transfer')),
  provider_transaction_id TEXT,
  expected_amount_minor   BIGINT NOT NULL CHECK (expected_amount_minor >= 0),
  currency                TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status                  TEXT NOT NULL CHECK (status IN ('pending', 'settled', 'failed', 'reversed', 'disputed')),
  settlement_id           TEXT,
  provider_status         TEXT,
  reconciled_at           TIMESTAMPTZ,
  attempt_count           INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, payment_reference),
  UNIQUE (tenant_id, school_id, school_instance_id, transaction_id)
);

CREATE INDEX IF NOT EXISTS idx_sf_pay_rt_tx_recon
  ON school_finance.payment_runtime_transactions (tenant_id, school_id, school_instance_id, provider, transaction_id);

-- 5. Durable Reconciliation Cursor Checkpoints
CREATE TABLE IF NOT EXISTS school_finance.payment_runtime_checkpoints (
  tenant_id           UUID NOT NULL,
  checkpoint_key      TEXT NOT NULL,
  cursor_value        TEXT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, checkpoint_key)
);

-- 6. Immutable Runtime Operational Audit Trail (APPEND-ONLY)
CREATE TABLE IF NOT EXISTS school_finance.payment_runtime_audit_events (
  id                              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  audit_id                        TEXT NOT NULL,
  tenant_id                       UUID NOT NULL,
  school_id                       UUID NOT NULL,
  school_instance_id              TEXT NOT NULL,
  operation_id                    TEXT NOT NULL,
  idempotency_key                 TEXT NOT NULL,
  correlation_id                  TEXT NOT NULL,
  logical_workload                TEXT NOT NULL,
  runtime_service_account_email   TEXT NOT NULL,
  provider                        TEXT NOT NULL,
  operation                       TEXT NOT NULL,
  status                          TEXT NOT NULL CHECK (status IN ('completed', 'idempotent_replay', 'failed', 'partial')),
  error_code                      TEXT,
  error_classification            TEXT,
  attempts                        INTEGER NOT NULL DEFAULT 0,
  duration_ms                     INTEGER NOT NULL DEFAULT 0,
  secret_version_ref              TEXT,
  payment_reference               TEXT,
  message                         TEXT NOT NULL,
  recorded_at                     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sf_pay_rt_audit_scope
  ON school_finance.payment_runtime_audit_events (tenant_id, school_id, recorded_at DESC);

-- Append-only guard for runtime operational audit log
CREATE OR REPLACE FUNCTION school_finance.reject_payment_runtime_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'SCHOOL_PAYMENT_RUNTIME_AUDIT_IMMUTABLE: school_finance.payment_runtime_audit_events is append-only.';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sf_pay_rt_audit_immutable
  ON school_finance.payment_runtime_audit_events;
CREATE TRIGGER trg_sf_pay_rt_audit_immutable
  BEFORE UPDATE OR DELETE ON school_finance.payment_runtime_audit_events
  FOR EACH ROW EXECUTE FUNCTION school_finance.reject_payment_runtime_audit_mutation();

-- Immutable tenant_id guard across all mutable runtime tables
CREATE OR REPLACE FUNCTION school_finance.prevent_payment_runtime_tenant_change()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'SCHOOL_PAYMENT_RUNTIME_TENANT_IMMUTABLE: tenant_id cannot be reassigned.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  tbl TEXT;
  pol_name TEXT;
  runtime_tables TEXT[] := ARRAY[
    'payment_runtime_provisioning',
    'payment_runtime_idempotency',
    'payment_runtime_locks',
    'payment_runtime_transactions',
    'payment_runtime_checkpoints',
    'payment_runtime_audit_events'
  ];
BEGIN
  FOREACH tbl IN ARRAY runtime_tables LOOP
    EXECUTE format('ALTER TABLE school_finance.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE school_finance.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON TABLE school_finance.%I FROM PUBLIC', tbl);

    pol_name := tbl || '_tenant_isolation';
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'school_finance'
        AND tablename = tbl
        AND policyname = pol_name
    ) THEN
      EXECUTE format(
        'CREATE POLICY %I ON school_finance.%I
           FOR ALL
           USING (
             production.is_verified_tenant_context(tenant_id)
             OR production.is_verified_control_plane_context()
           )
           WITH CHECK (
             production.is_verified_tenant_context(tenant_id)
             OR production.is_verified_control_plane_context()
           )',
        pol_name,
        tbl
      );
    END IF;

    IF tbl <> 'payment_runtime_audit_events' THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_%I_tenant_immutable ON school_finance.%I', tbl, tbl);
      EXECUTE format(
        'CREATE TRIGGER trg_%I_tenant_immutable
           BEFORE UPDATE ON school_finance.%I
           FOR EACH ROW EXECUTE FUNCTION school_finance.prevent_payment_runtime_tenant_change()',
        tbl,
        tbl
      );
    END IF;
  END LOOP;
END
$$;
