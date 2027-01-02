-- =============================================================================
-- Migration 118: Curriculum Server School Instance Billing & Payments Runtime
-- (CSIBPR) Durable Persistence — Invoices, Payment Collection/Disbursement
-- Transactions, Verified Webhooks, Reconciliation, F20 Outbox & Audit Trail
-- =============================================================================
-- Target Database:
--   - Default schools: Central Supabase PostgreSQL (school-level isolation via
--     ENABLE + FORCE ROW LEVEL SECURITY).
--   - Standalone schools: Dedicated Cloud SQL PostgreSQL (`standaloneSchoolSafe`).
--   - SCME control-plane DB (`curriculum_scme`) and platform SaaS billing
--     (`billing.*`) remain strictly untouched and separate.
--
-- Security & Architectural Invariants:
--   * Extends the authoritative `school_finance` schema (Migrations 109 & 113)
--     rather than creating a competing finance schema or second general ledger.
--   * Stores ZERO raw PSP secret keys, webhook secrets, or Secret Manager
--     payloads. SCME + Google Secret Manager remain sole credential authority.
--   * Enforces ENABLE + FORCE ROW LEVEL SECURITY and REVOKE ALL FROM PUBLIC on
--     every table, using `production.is_verified_tenant_context(tenant_id)`.
--   * Immutable append-only triggers guard webhook ingestion and audit logs.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS school_finance;

-- 1. School Service Billing & Fee Invoices (F21.1)
CREATE TABLE IF NOT EXISTS school_finance.csibpr_invoices (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL,
  school_id             UUID NOT NULL,
  school_instance_id    TEXT NOT NULL CHECK (char_length(trim(school_instance_id)) > 0),
  invoice_number        TEXT NOT NULL CHECK (char_length(trim(invoice_number)) > 0),
  payer_type            TEXT NOT NULL CHECK (payer_type IN ('student', 'parent_guardian', 'sponsor', 'staff', 'external')),
  payer_reference_id    TEXT NOT NULL CHECK (char_length(trim(payer_reference_id)) > 0),
  payer_name            TEXT NOT NULL CHECK (char_length(trim(payer_name)) > 0),
  payer_email           TEXT,
  academic_session      TEXT,
  academic_term         TEXT,
  currency              TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  subtotal_minor        BIGINT NOT NULL CHECK (subtotal_minor >= 0),
  discount_minor        BIGINT NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  total_amount_minor    BIGINT NOT NULL CHECK (total_amount_minor >= 0),
  amount_paid_minor     BIGINT NOT NULL DEFAULT 0 CHECK (amount_paid_minor >= 0),
  balance_due_minor     BIGINT NOT NULL CHECK (balance_due_minor >= 0),
  status                TEXT NOT NULL CHECK (status IN (
    'draft', 'issued', 'partially_paid', 'paid', 'overdue', 'voided', 'refunded'
  )),
  due_date              DATE NOT NULL,
  f20_journal_entry_id  UUID,
  created_by            TEXT NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, school_id, invoice_number)
);

CREATE INDEX IF NOT EXISTS idx_csibpr_invoices_scope_status
  ON school_finance.csibpr_invoices (tenant_id, school_id, status, due_date);

-- 2. Invoice Line Items
CREATE TABLE IF NOT EXISTS school_finance.csibpr_invoice_line_items (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL,
  school_id           UUID NOT NULL,
  invoice_id          UUID NOT NULL REFERENCES school_finance.csibpr_invoices(id) ON DELETE CASCADE,
  description         TEXT NOT NULL CHECK (char_length(trim(description)) > 0),
  category            TEXT NOT NULL CHECK (category IN (
    'tuition_fee', 'school_service', 'examination_fee', 'boarding_fee',
    'transport_fee', 'library_fee', 'pta_levy', 'other_school_billing'
  )),
  quantity            INTEGER NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_amount_minor   BIGINT NOT NULL CHECK (unit_amount_minor >= 0),
  total_amount_minor  BIGINT NOT NULL CHECK (total_amount_minor >= 0),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_csibpr_invoice_lines_invoice
  ON school_finance.csibpr_invoice_line_items (tenant_id, invoice_id);

-- 3. School-Instance Payment Transactions (Collections, Disbursements & Refunds)
CREATE TABLE IF NOT EXISTS school_finance.csibpr_transactions (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID NOT NULL,
  school_id               UUID NOT NULL,
  school_instance_id      TEXT NOT NULL CHECK (char_length(trim(school_instance_id)) > 0),
  invoice_id              UUID REFERENCES school_finance.csibpr_invoices(id) ON DELETE RESTRICT,
  payroll_batch_id        UUID,
  payroll_line_item_id    UUID,
  direction               TEXT NOT NULL CHECK (direction IN ('collection', 'disbursement', 'refund')),
  provider_code           TEXT NOT NULL CHECK (provider_code IN (
    'paystack', 'flutterwave', 'stripe', 'opay', 'interswitch', 'bank_transfer'
  )),
  idempotency_key         TEXT NOT NULL CHECK (char_length(trim(idempotency_key)) > 0),
  transaction_reference   TEXT NOT NULL CHECK (char_length(trim(transaction_reference)) > 0),
  provider_transaction_id TEXT,
  amount_minor            BIGINT NOT NULL CHECK (amount_minor > 0),
  provider_fee_minor      BIGINT NOT NULL DEFAULT 0 CHECK (provider_fee_minor >= 0),
  refunded_amount_minor   BIGINT NOT NULL DEFAULT 0 CHECK (refunded_amount_minor >= 0),
  currency                TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  status                  TEXT NOT NULL CHECK (status IN (
    'initialized', 'pending', 'pending_verification', 'succeeded',
    'failed', 'reversed', 'refunded', 'partially_refunded', 'disputed'
  )),
  checkout_url            TEXT,
  payer_email             TEXT,
  narration               TEXT NOT NULL,
  provider_verified       BOOLEAN NOT NULL DEFAULT false,
  provider_status_raw     TEXT,
  verified_at             TIMESTAMPTZ,
  f20_journal_entry_id    UUID,
  failure_code            TEXT,
  failure_reason          TEXT,
  initiated_by            TEXT NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, school_id, idempotency_key),
  UNIQUE (tenant_id, school_id, transaction_reference)
);

CREATE INDEX IF NOT EXISTS idx_csibpr_tx_scope_status
  ON school_finance.csibpr_transactions (tenant_id, school_id, school_instance_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_csibpr_tx_invoice
  ON school_finance.csibpr_transactions (tenant_id, invoice_id)
  WHERE invoice_id IS NOT NULL;

-- 4. Verified Webhook Ingestion Ledger (APPEND-ONLY, Idempotent by Provider Event ID)
CREATE TABLE IF NOT EXISTS school_finance.csibpr_webhook_events (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL,
  school_id             UUID NOT NULL,
  school_instance_id    TEXT NOT NULL CHECK (char_length(trim(school_instance_id)) > 0),
  provider_code         TEXT NOT NULL CHECK (provider_code IN (
    'paystack', 'flutterwave', 'stripe', 'opay', 'interswitch', 'bank_transfer'
  )),
  provider_event_id     TEXT NOT NULL CHECK (char_length(trim(provider_event_id)) > 0),
  event_type            TEXT NOT NULL,
  transaction_reference TEXT,
  signature_verified    BOOLEAN NOT NULL,
  processing_status     TEXT NOT NULL CHECK (processing_status IN (
    'processed', 'duplicate_ignored', 'rejected_signature', 'failed_verification'
  )),
  verification_outcome  TEXT,
  payload_hash_sha256   TEXT NOT NULL CHECK (char_length(payload_hash_sha256) = 64),
  received_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at          TIMESTAMPTZ,
  UNIQUE (tenant_id, school_id, provider_code, provider_event_id)
);

CREATE INDEX IF NOT EXISTS idx_csibpr_webhooks_scope
  ON school_finance.csibpr_webhook_events (tenant_id, school_id, received_at DESC);

-- 5. Provider & Internal Reconciliation Entries (F21.7)
CREATE TABLE IF NOT EXISTS school_finance.csibpr_reconciliation_entries (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id                UUID NOT NULL,
  tenant_id             UUID NOT NULL,
  school_id             UUID NOT NULL,
  school_instance_id    TEXT NOT NULL,
  transaction_id        UUID NOT NULL REFERENCES school_finance.csibpr_transactions(id) ON DELETE RESTRICT,
  transaction_reference TEXT NOT NULL,
  provider_code         TEXT NOT NULL,
  internal_status       TEXT NOT NULL,
  provider_status       TEXT NOT NULL,
  internal_amount_minor BIGINT NOT NULL,
  provider_amount_minor BIGINT,
  discrepancy_type      TEXT NOT NULL CHECK (discrepancy_type IN (
    'none', 'status_mismatch', 'amount_mismatch', 'currency_mismatch',
    'missing_at_provider', 'unverified_pending'
  )),
  resolution_action     TEXT NOT NULL CHECK (resolution_action IN (
    'matched', 'auto_updated_from_provider', 'flagged_for_bursar_review', 'failed_closed'
  )),
  notes                 TEXT NOT NULL,
  reconciled_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_csibpr_recon_scope
  ON school_finance.csibpr_reconciliation_entries (tenant_id, school_id, run_id, discrepancy_type);

-- 6. Durable Retryable F20 Accounting Outbox (Zero Duplicate Ledger Posting)
CREATE TABLE IF NOT EXISTS school_finance.csibpr_f20_outbox_events (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL,
  school_id             UUID NOT NULL,
  school_instance_id    TEXT NOT NULL,
  event_type            TEXT NOT NULL CHECK (event_type IN (
    'invoice_issued', 'payment_settled', 'payment_refunded', 'payment_reversed'
  )),
  idempotency_key       TEXT NOT NULL,
  source_reference_id   TEXT NOT NULL,
  payload_jsonb         JSONB NOT NULL DEFAULT '{}'::jsonb,
  status                TEXT NOT NULL CHECK (status IN (
    'pending', 'posted', 'f20_unavailable', 'failed_retryable'
  )),
  f20_journal_entry_id  UUID,
  attempt_count         INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error            TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, school_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_csibpr_f20_outbox_pending
  ON school_finance.csibpr_f20_outbox_events (tenant_id, school_id, status)
  WHERE status <> 'posted';

-- 7. Immutable CSIBPR Audit Trail (APPEND-ONLY)
CREATE TABLE IF NOT EXISTS school_finance.csibpr_audit_events (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL,
  school_id           UUID NOT NULL,
  school_instance_id  TEXT NOT NULL,
  actor_user_id       TEXT NOT NULL,
  actor_role          TEXT NOT NULL,
  action              TEXT NOT NULL,
  target_type         TEXT NOT NULL CHECK (target_type IN (
    'invoice', 'transaction', 'webhook', 'reconciliation', 'refund', 'provider', 'runtime'
  )),
  target_id           TEXT NOT NULL,
  outcome             TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied', 'failed')),
  correlation_id      TEXT NOT NULL,
  details_jsonb       JSONB NOT NULL DEFAULT '{}'::jsonb,
  recorded_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_csibpr_audit_scope
  ON school_finance.csibpr_audit_events (tenant_id, school_id, recorded_at DESC);

-- =============================================================================
-- Append-Only & Tenant Immutability Triggers
-- =============================================================================
CREATE OR REPLACE FUNCTION school_finance.prevent_csibpr_append_only_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'CSIBPR_IMMUTABLE_RECORD: % records are append-only and cannot be modified or deleted.', TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS trg_csibpr_webhook_events_append_only ON school_finance.csibpr_webhook_events;
CREATE TRIGGER trg_csibpr_webhook_events_append_only
  BEFORE UPDATE OR DELETE ON school_finance.csibpr_webhook_events
  FOR EACH ROW EXECUTE FUNCTION school_finance.prevent_csibpr_append_only_mutation();

DROP TRIGGER IF EXISTS trg_csibpr_audit_events_append_only ON school_finance.csibpr_audit_events;
CREATE TRIGGER trg_csibpr_audit_events_append_only
  BEFORE UPDATE OR DELETE ON school_finance.csibpr_audit_events
  FOR EACH ROW EXECUTE FUNCTION school_finance.prevent_csibpr_append_only_mutation();

-- Prevent tenant_id mutation on mutable tables
DROP TRIGGER IF EXISTS trg_csibpr_invoices_tenant_immutable ON school_finance.csibpr_invoices;
CREATE TRIGGER trg_csibpr_invoices_tenant_immutable
  BEFORE UPDATE ON school_finance.csibpr_invoices
  FOR EACH ROW EXECUTE FUNCTION production.prevent_tenant_column_change();

DROP TRIGGER IF EXISTS trg_csibpr_invoice_lines_tenant_immutable ON school_finance.csibpr_invoice_line_items;
CREATE TRIGGER trg_csibpr_invoice_lines_tenant_immutable
  BEFORE UPDATE ON school_finance.csibpr_invoice_line_items
  FOR EACH ROW EXECUTE FUNCTION production.prevent_tenant_column_change();

DROP TRIGGER IF EXISTS trg_csibpr_transactions_tenant_immutable ON school_finance.csibpr_transactions;
CREATE TRIGGER trg_csibpr_transactions_tenant_immutable
  BEFORE UPDATE ON school_finance.csibpr_transactions
  FOR EACH ROW EXECUTE FUNCTION production.prevent_tenant_column_change();

DROP TRIGGER IF EXISTS trg_csibpr_recon_tenant_immutable ON school_finance.csibpr_reconciliation_entries;
CREATE TRIGGER trg_csibpr_recon_tenant_immutable
  BEFORE UPDATE ON school_finance.csibpr_reconciliation_entries
  FOR EACH ROW EXECUTE FUNCTION production.prevent_tenant_column_change();

DROP TRIGGER IF EXISTS trg_csibpr_f20_outbox_tenant_immutable ON school_finance.csibpr_f20_outbox_events;
CREATE TRIGGER trg_csibpr_f20_outbox_tenant_immutable
  BEFORE UPDATE ON school_finance.csibpr_f20_outbox_events
  FOR EACH ROW EXECUTE FUNCTION production.prevent_tenant_column_change();

-- =============================================================================
-- Mandatory Forced Row Level Security & Least-Privilege Revocation
-- =============================================================================
REVOKE ALL ON TABLE school_finance.csibpr_invoices FROM PUBLIC;
REVOKE ALL ON TABLE school_finance.csibpr_invoice_line_items FROM PUBLIC;
REVOKE ALL ON TABLE school_finance.csibpr_transactions FROM PUBLIC;
REVOKE ALL ON TABLE school_finance.csibpr_webhook_events FROM PUBLIC;
REVOKE ALL ON TABLE school_finance.csibpr_reconciliation_entries FROM PUBLIC;
REVOKE ALL ON TABLE school_finance.csibpr_f20_outbox_events FROM PUBLIC;
REVOKE ALL ON TABLE school_finance.csibpr_audit_events FROM PUBLIC;

ALTER TABLE school_finance.csibpr_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_finance.csibpr_invoices FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_csibpr_invoices_tenant ON school_finance.csibpr_invoices;
CREATE POLICY p_csibpr_invoices_tenant ON school_finance.csibpr_invoices
  USING (production.is_verified_tenant_context(tenant_id))
  WITH CHECK (production.is_verified_tenant_context(tenant_id));

ALTER TABLE school_finance.csibpr_invoice_line_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_finance.csibpr_invoice_line_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_csibpr_invoice_lines_tenant ON school_finance.csibpr_invoice_line_items;
CREATE POLICY p_csibpr_invoice_lines_tenant ON school_finance.csibpr_invoice_line_items
  USING (production.is_verified_tenant_context(tenant_id))
  WITH CHECK (production.is_verified_tenant_context(tenant_id));

ALTER TABLE school_finance.csibpr_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_finance.csibpr_transactions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_csibpr_transactions_tenant ON school_finance.csibpr_transactions;
CREATE POLICY p_csibpr_transactions_tenant ON school_finance.csibpr_transactions
  USING (production.is_verified_tenant_context(tenant_id))
  WITH CHECK (production.is_verified_tenant_context(tenant_id));

ALTER TABLE school_finance.csibpr_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_finance.csibpr_webhook_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_csibpr_webhook_events_tenant ON school_finance.csibpr_webhook_events;
CREATE POLICY p_csibpr_webhook_events_tenant ON school_finance.csibpr_webhook_events
  USING (production.is_verified_tenant_context(tenant_id))
  WITH CHECK (production.is_verified_tenant_context(tenant_id));

ALTER TABLE school_finance.csibpr_reconciliation_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_finance.csibpr_reconciliation_entries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_csibpr_recon_tenant ON school_finance.csibpr_reconciliation_entries;
CREATE POLICY p_csibpr_recon_tenant ON school_finance.csibpr_reconciliation_entries
  USING (production.is_verified_tenant_context(tenant_id))
  WITH CHECK (production.is_verified_tenant_context(tenant_id));

ALTER TABLE school_finance.csibpr_f20_outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_finance.csibpr_f20_outbox_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_csibpr_f20_outbox_tenant ON school_finance.csibpr_f20_outbox_events;
CREATE POLICY p_csibpr_f20_outbox_tenant ON school_finance.csibpr_f20_outbox_events
  USING (production.is_verified_tenant_context(tenant_id))
  WITH CHECK (production.is_verified_tenant_context(tenant_id));

ALTER TABLE school_finance.csibpr_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_finance.csibpr_audit_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_csibpr_audit_events_tenant ON school_finance.csibpr_audit_events;
CREATE POLICY p_csibpr_audit_events_tenant ON school_finance.csibpr_audit_events
  USING (production.is_verified_tenant_context(tenant_id))
  WITH CHECK (production.is_verified_tenant_context(tenant_id));
