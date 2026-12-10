-- Migration 045: Bursary PSP Multi-Split (Independent Reusable Feature)
-- Extends school_finance (029/030/036/037) with fee schedules, installment plans,
-- discounts/waivers, student invoices, multi-beneficiary allocation rules + proprietor
-- maker-checker approval, Paystack/Flutterwave/OPay transaction & split distributions,
-- HMAC webhook ingestion + dead-letter queue, balanced immutable double-entry general ledger,
-- settlement reconciliation, refunds/reversals, and verifiable official receipts.

CREATE OR REPLACE FUNCTION school_finance.reject_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'School finance double-entry ledger, split distributions, and receipts are immutable.';
END;
$$;

CREATE TABLE IF NOT EXISTS school_finance.fee_schedules (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  fee_policy_id UUID NOT NULL,
  title TEXT NOT NULL,
  academic_session TEXT NOT NULL,
  term TEXT NOT NULL,
  class_group_label TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency IN ('NGN', 'GHS', 'KES', 'USD')),
  line_items JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(line_items) = 'array'),
  total_amount_minor BIGINT NOT NULL CHECK (total_amount_minor >= 0),
  due_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'archived')),
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id, fee_policy_id) REFERENCES school_finance.fee_policies (tenant_id, school_id, id)
);

CREATE TABLE IF NOT EXISTS school_finance.installment_plans (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  fee_schedule_id UUID NOT NULL,
  plan_name TEXT NOT NULL,
  installments JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(installments) = 'array'),
  allow_partial_payments BOOLEAN NOT NULL DEFAULT true,
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, fee_schedule_id)
    REFERENCES school_finance.fee_schedules (tenant_id, school_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS school_finance.student_invoices (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  student_id UUID NOT NULL,
  fee_schedule_id UUID,
  installment_plan_id UUID,
  invoice_number TEXT NOT NULL,
  academic_session TEXT NOT NULL,
  term TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency IN ('NGN', 'GHS', 'KES', 'USD')),
  gross_amount_minor BIGINT NOT NULL CHECK (gross_amount_minor >= 0),
  discount_amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (discount_amount_minor >= 0),
  penalty_amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (penalty_amount_minor >= 0),
  net_amount_minor BIGINT GENERATED ALWAYS AS (GREATEST(0, gross_amount_minor - discount_amount_minor + penalty_amount_minor)) STORED,
  paid_amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (paid_amount_minor >= 0),
  status TEXT NOT NULL DEFAULT 'issued'
    CHECK (status IN ('draft', 'issued', 'partially_paid', 'paid', 'overdue', 'voided', 'refunded')),
  due_date DATE NOT NULL,
  issued_by UUID NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, invoice_number),
  UNIQUE (tenant_id, school_id, id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, student_id) REFERENCES production.students (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS school_finance.invoice_line_items (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  invoice_id UUID NOT NULL,
  item_code TEXT NOT NULL,
  description TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  unit_amount_minor BIGINT NOT NULL CHECK (unit_amount_minor >= 0),
  line_total_minor BIGINT GENERATED ALWAYS AS (quantity * unit_amount_minor) STORED,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, invoice_id)
    REFERENCES school_finance.student_invoices (tenant_id, school_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS school_finance.fee_adjustments (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  invoice_id UUID NOT NULL,
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('discount', 'scholarship', 'waiver', 'late_penalty')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 3),
  approved_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, invoice_id)
    REFERENCES school_finance.student_invoices (tenant_id, school_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS school_finance.allocation_rules (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  rule_name TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('paystack', 'flutterwave', 'opay')),
  split_mode TEXT NOT NULL CHECK (split_mode IN ('percentage_bps', 'flat_minor_with_residual')),
  beneficiaries JSONB NOT NULL CHECK (jsonb_typeof(beneficiaries) = 'array'),
  provider_split_code TEXT,
  external_split_supported BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'pending_proprietor_approval'
    CHECK (status IN ('pending_proprietor_approval', 'approved', 'rejected', 'superseded')),
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS school_finance.allocation_rule_approvals (
  tenant_id UUID NOT NULL,
  school_id UUID NOT NULL,
  rule_id UUID NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  approved_by UUID NOT NULL,
  notes TEXT,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, rule_id),
  FOREIGN KEY (tenant_id, school_id, rule_id)
    REFERENCES school_finance.allocation_rules (tenant_id, school_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, approved_by) REFERENCES production.memberships (tenant_id, user_id)
);

CREATE TRIGGER allocation_rule_approvals_immutable
  BEFORE UPDATE OR DELETE ON school_finance.allocation_rule_approvals
  FOR EACH ROW EXECUTE FUNCTION school_finance.reject_ledger_mutation();

CREATE TABLE IF NOT EXISTS school_finance.psp_transactions (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  invoice_id UUID NOT NULL,
  student_id UUID NOT NULL,
  allocation_rule_id UUID NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('paystack', 'flutterwave', 'opay')),
  reference TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  provider_fee_minor BIGINT NOT NULL DEFAULT 0 CHECK (provider_fee_minor >= 0),
  provider_authorization_url TEXT,
  provider_access_code TEXT,
  split_execution_mode TEXT NOT NULL CHECK (split_execution_mode IN ('external_psp_multi_split', 'internal_ledger_split_with_disbursement')),
  status TEXT NOT NULL DEFAULT 'initialized'
    CHECK (status IN ('initialized', 'pending', 'succeeded', 'failed', 'reversed', 'refunded')),
  initiated_by UUID NOT NULL,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, reference),
  UNIQUE (tenant_id, school_id, idempotency_key),
  UNIQUE (tenant_id, school_id, id),
  FOREIGN KEY (tenant_id, school_id, invoice_id)
    REFERENCES school_finance.student_invoices (tenant_id, school_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, school_id, allocation_rule_id)
    REFERENCES school_finance.allocation_rules (tenant_id, school_id, id)
);

CREATE TABLE IF NOT EXISTS school_finance.psp_split_distributions (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  transaction_id UUID NOT NULL,
  beneficiary_code TEXT NOT NULL,
  beneficiary_name TEXT NOT NULL,
  subaccount_code TEXT,
  share_bps INTEGER NOT NULL CHECK (share_bps BETWEEN 0 AND 10000),
  allocated_minor BIGINT NOT NULL CHECK (allocated_minor >= 0),
  execution_channel TEXT NOT NULL CHECK (execution_channel IN ('psp_gateway_split', 'internal_disbursement_pending')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, transaction_id)
    REFERENCES school_finance.psp_transactions (tenant_id, school_id, id) ON DELETE CASCADE
);

CREATE TRIGGER psp_split_distributions_immutable
  BEFORE UPDATE OR DELETE ON school_finance.psp_split_distributions
  FOR EACH ROW EXECUTE FUNCTION school_finance.reject_ledger_mutation();

CREATE TABLE IF NOT EXISTS school_finance.webhook_events (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('paystack', 'flutterwave', 'opay')),
  external_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  reference TEXT NOT NULL,
  signature_verified BOOLEAN NOT NULL,
  payload JSONB NOT NULL,
  processing_status TEXT NOT NULL DEFAULT 'received'
    CHECK (processing_status IN ('received', 'processed', 'ignored_duplicate', 'dead_lettered')),
  processed_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, provider, external_event_id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS school_finance.webhook_dead_letters (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  webhook_event_id UUID NOT NULL,
  provider TEXT NOT NULL,
  failure_reason TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  resolved BOOLEAN NOT NULL DEFAULT false,
  resolved_by UUID,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, webhook_event_id)
    REFERENCES school_finance.webhook_events (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS school_finance.ledger_journals (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('invoice_issued', 'payment_settled', 'split_allocated', 'fee_adjustment', 'refund_issued', 'reconciliation_adjustment')),
  source_id UUID NOT NULL,
  description TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  total_debit_minor BIGINT NOT NULL CHECK (total_debit_minor > 0),
  total_credit_minor BIGINT NOT NULL CHECK (total_credit_minor = total_debit_minor),
  posted_by UUID,
  posted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, source_type, source_id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE
);

CREATE TRIGGER ledger_journals_immutable
  BEFORE UPDATE OR DELETE ON school_finance.ledger_journals
  FOR EACH ROW EXECUTE FUNCTION school_finance.reject_ledger_mutation();

CREATE TABLE IF NOT EXISTS school_finance.ledger_entries (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  journal_id UUID NOT NULL,
  account_code TEXT NOT NULL,
  account_name TEXT NOT NULL,
  entry_side TEXT NOT NULL CHECK (entry_side IN ('debit', 'credit')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL DEFAULT 'NGN',
  student_id UUID,
  beneficiary_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, journal_id)
    REFERENCES school_finance.ledger_journals (tenant_id, id) ON DELETE RESTRICT
);

CREATE TRIGGER ledger_entries_immutable
  BEFORE UPDATE OR DELETE ON school_finance.ledger_entries
  FOR EACH ROW EXECUTE FUNCTION school_finance.reject_ledger_mutation();

CREATE TABLE IF NOT EXISTS school_finance.settlement_reconciliations (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('paystack', 'flutterwave', 'opay')),
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  expected_minor BIGINT NOT NULL CHECK (expected_minor >= 0),
  settled_minor BIGINT NOT NULL CHECK (settled_minor >= 0),
  discrepancy_minor BIGINT GENERATED ALWAYS AS (settled_minor - expected_minor) STORED,
  status TEXT NOT NULL DEFAULT 'matched' CHECK (status IN ('matched', 'discrepancy_flagged', 'resolved')),
  notes TEXT,
  reconciled_by UUID NOT NULL,
  reconciled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS school_finance.refunds_and_reversals (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  transaction_id UUID NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 5),
  provider_refund_ref TEXT,
  status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'settled', 'failed')),
  requested_by UUID NOT NULL,
  approved_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id, transaction_id)
    REFERENCES school_finance.psp_transactions (tenant_id, school_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS school_finance.official_receipts (
  tenant_id UUID NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  transaction_id UUID NOT NULL,
  invoice_id UUID NOT NULL,
  student_id UUID NOT NULL,
  receipt_number TEXT NOT NULL,
  verification_hash TEXT NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL DEFAULT 'NGN',
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, receipt_number),
  UNIQUE (tenant_id, transaction_id),
  FOREIGN KEY (tenant_id, school_id, transaction_id)
    REFERENCES school_finance.psp_transactions (tenant_id, school_id, id) ON DELETE RESTRICT
);

CREATE TRIGGER official_receipts_immutable
  BEFORE UPDATE OR DELETE ON school_finance.official_receipts
  FOR EACH ROW EXECUTE FUNCTION school_finance.reject_ledger_mutation();

DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'school_finance.fee_schedules',
    'school_finance.installment_plans',
    'school_finance.student_invoices',
    'school_finance.invoice_line_items',
    'school_finance.fee_adjustments',
    'school_finance.allocation_rules',
    'school_finance.allocation_rule_approvals',
    'school_finance.psp_transactions',
    'school_finance.psp_split_distributions',
    'school_finance.webhook_events',
    'school_finance.webhook_dead_letters',
    'school_finance.ledger_journals',
    'school_finance.ledger_entries',
    'school_finance.settlement_reconciliations',
    'school_finance.refunds_and_reversals',
    'school_finance.official_receipts'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
       USING (tenant_id::text = production.current_tenant_id())
       WITH CHECK (tenant_id::text = production.current_tenant_id())',
      tbl
    );
  END LOOP;
END $$;

INSERT INTO production.permissions (code, description) VALUES
  ('bursary.fees.read', 'Read bursary fee schedules, installment plans, and student invoices'),
  ('bursary.fees.manage', 'Create and manage bursary fee schedules, installment plans, and adjustments'),
  ('bursary.invoices.manage', 'Generate and manage student invoices and official receipts'),
  ('bursary.splits.manage', 'Configure multi-beneficiary PSP split allocation rules'),
  ('bursary.splits.approve', 'Proprietor maker-checker approval of bursary split allocation rules'),
  ('bursary.payments.initiate', 'Initialize fee payments and verify PSP transaction outcomes'),
  ('bursary.ledger.read', 'Read double-entry general ledger journals, split distributions, and receipts'),
  ('bursary.reconcile.manage', 'Run settlement reconciliations and manage webhook dead letters'),
  ('bursary.refunds.manage', 'Issue and approve fee refunds and reversals')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  ('tenant_admin', 'bursary.fees.read'),
  ('tenant_admin', 'bursary.fees.manage'),
  ('tenant_admin', 'bursary.invoices.manage'),
  ('tenant_admin', 'bursary.splits.manage'),
  ('tenant_admin', 'bursary.payments.initiate'),
  ('tenant_admin', 'bursary.ledger.read'),
  ('tenant_admin', 'bursary.reconcile.manage'),
  ('proprietor', 'bursary.fees.read'),
  ('proprietor', 'bursary.splits.approve'),
  ('proprietor', 'bursary.ledger.read'),
  ('proprietor', 'bursary.reconcile.manage'),
  ('proprietor', 'bursary.refunds.manage'),
  ('principal', 'bursary.fees.read'),
  ('principal', 'bursary.fees.manage'),
  ('principal', 'bursary.invoices.manage'),
  ('principal', 'bursary.splits.manage'),
  ('principal', 'bursary.ledger.read'),
  ('principal', 'bursary.refunds.manage'),
  ('principal_administrator', 'bursary.fees.read'),
  ('principal_administrator', 'bursary.fees.manage'),
  ('principal_administrator', 'bursary.invoices.manage'),
  ('principal_administrator', 'bursary.splits.manage'),
  ('principal_administrator', 'bursary.ledger.read'),
  ('bursar', 'bursary.fees.read'),
  ('bursar', 'bursary.fees.manage'),
  ('bursar', 'bursary.invoices.manage'),
  ('bursar', 'bursary.splits.manage'),
  ('bursar', 'bursary.payments.initiate'),
  ('bursar', 'bursary.ledger.read'),
  ('bursar', 'bursary.reconcile.manage'),
  ('bursar', 'bursary.refunds.manage'),
  ('parent', 'bursary.fees.read'),
  ('parent', 'bursary.payments.initiate'),
  ('student', 'bursary.fees.read')
ON CONFLICT (role_code, permission_code) DO NOTHING;
