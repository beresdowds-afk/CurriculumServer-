-- Migration 049: Payment Provider Connectivity & School Finance Accounting
-- Adds billing.payment_provider_accounts (synchronized from payment-provider-provisioner)
-- and complete school_finance accounting (Chart of Accounts, immutable double-entry journals,
-- expenses, payroll runs, authorized disbursements) with strict separation from platform billing.

CREATE SCHEMA IF NOT EXISTS billing;
CREATE SCHEMA IF NOT EXISTS school_finance;

CREATE OR REPLACE FUNCTION school_finance.reject_immutable_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Posted school finance accounting ledger entries are immutable; post a reversal entry instead.';
END;
$$;

-- 1. Payment Provider Connectivity — Synchronized School Provider Accounts (Feature 36)
CREATE TABLE IF NOT EXISTS billing.payment_provider_accounts (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('paystack', 'flutterwave', 'opay', 'interswitch', 'bank_transfer')),
  merchant_reference TEXT NOT NULL,
  account_reference TEXT NOT NULL,
  subaccount_reference TEXT,
  settlement_account_reference TEXT,
  settlement_account_verified BOOLEAN NOT NULL DEFAULT false,
  webhook_registration_reference TEXT NOT NULL,
  webhook_signature_configured BOOLEAN NOT NULL DEFAULT false,
  verified_capabilities TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  credential_secret_version TEXT NOT NULL,
  account_status TEXT NOT NULL CHECK (account_status IN ('active', 'suspended', 'revoked')),
  healthy BOOLEAN NOT NULL DEFAULT false,
  last_operation_id TEXT NOT NULL,
  last_provider_response_reference TEXT NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, provider)
);

CREATE TABLE IF NOT EXISTS billing.payment_provider_provisioning_ops (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  school_id UUID NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('paystack', 'flutterwave', 'opay', 'interswitch', 'bank_transfer')),
  operation TEXT NOT NULL CHECK (operation IN ('onboard', 'rotate_credentials', 'health_check', 'suspend', 'revoke')),
  piam_approval_id TEXT NOT NULL,
  credential_secret_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('dispatched', 'synchronized', 'failed')),
  provider_response_reference TEXT,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, operation_id)
);

-- 2. School Finance — Chart of Accounts (Feature 20)
CREATE TABLE IF NOT EXISTS school_finance.chart_of_accounts (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  account_code TEXT NOT NULL,
  account_name TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  normal_balance TEXT NOT NULL CHECK (normal_balance IN ('debit', 'credit')),
  currency TEXT NOT NULL DEFAULT 'NGN',
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, account_code)
);

-- 3. School Finance — Immutable Double-Entry Journal Headers & Lines
CREATE TABLE IF NOT EXISTS school_finance.journal_entries (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  journal_number TEXT NOT NULL,
  entry_date DATE NOT NULL DEFAULT CURRENT_DATE,
  description TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('manual', 'tuition_invoice', 'payment_receipt', 'expense', 'payroll', 'disbursement', 'reversal')),
  source_reference_id TEXT,
  reverses_journal_id UUID,
  total_debit_minor BIGINT NOT NULL CHECK (total_debit_minor > 0),
  total_credit_minor BIGINT NOT NULL CHECK (total_credit_minor > 0 AND total_credit_minor = total_debit_minor),
  currency TEXT NOT NULL DEFAULT 'NGN',
  posted_by UUID NOT NULL,
  posted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, journal_number)
);

CREATE TABLE IF NOT EXISTS school_finance.journal_lines (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  journal_entry_id UUID NOT NULL,
  account_id UUID NOT NULL,
  debit_minor BIGINT NOT NULL DEFAULT 0 CHECK (debit_minor >= 0),
  credit_minor BIGINT NOT NULL DEFAULT 0 CHECK (credit_minor >= 0),
  memo TEXT,
  CHECK ((debit_minor > 0 AND credit_minor = 0) OR (credit_minor > 0 AND debit_minor = 0)),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, journal_entry_id)
    REFERENCES school_finance.journal_entries(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, account_id)
    REFERENCES school_finance.chart_of_accounts(tenant_id, id) ON DELETE RESTRICT
);

DROP TRIGGER IF EXISTS school_finance_journal_entries_immutable ON school_finance.journal_entries;
CREATE TRIGGER school_finance_journal_entries_immutable
  BEFORE UPDATE OR DELETE ON school_finance.journal_entries
  FOR EACH ROW EXECUTE FUNCTION school_finance.reject_immutable_ledger_mutation();

DROP TRIGGER IF EXISTS school_finance_journal_lines_immutable ON school_finance.journal_lines;
CREATE TRIGGER school_finance_journal_lines_immutable
  BEFORE UPDATE OR DELETE ON school_finance.journal_lines
  FOR EACH ROW EXECUTE FUNCTION school_finance.reject_immutable_ledger_mutation();

-- 4. School Finance — Expenses
CREATE TABLE IF NOT EXISTS school_finance.expenses (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  expense_number TEXT NOT NULL,
  category TEXT NOT NULL,
  vendor_name TEXT NOT NULL,
  description TEXT NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL DEFAULT 'NGN',
  expense_account_id UUID NOT NULL,
  payment_account_id UUID NOT NULL,
  voucher_storage_object_id UUID,
  status TEXT NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval', 'approved', 'rejected', 'posted')),
  requested_by UUID NOT NULL,
  approved_by UUID,
  approved_at TIMESTAMPTZ,
  journal_entry_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, expense_number)
);

-- 5. School Finance — Payroll Runs & Authorized Disbursements
CREATE TABLE IF NOT EXISTS school_finance.payroll_runs (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  pay_period TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  staff_count INTEGER NOT NULL CHECK (staff_count > 0),
  total_gross_minor BIGINT NOT NULL CHECK (total_gross_minor > 0),
  total_deductions_minor BIGINT NOT NULL DEFAULT 0 CHECK (total_deductions_minor >= 0),
  total_net_minor BIGINT NOT NULL CHECK (total_net_minor > 0 AND total_net_minor = total_gross_minor - total_deductions_minor),
  line_items JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(line_items) = 'array'),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_proprietor_approval', 'approved', 'posted', 'rejected')),
  prepared_by UUID NOT NULL,
  approved_by UUID,
  approved_at TIMESTAMPTZ,
  journal_entry_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, school_id, pay_period)
);

CREATE TABLE IF NOT EXISTS school_finance.disbursements (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  disbursement_type TEXT NOT NULL CHECK (disbursement_type IN ('payroll', 'vendor_expense', 'refund', 'petty_cash')),
  reference_id UUID NOT NULL,
  beneficiary_name TEXT NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL DEFAULT 'pending_authorization' CHECK (status IN ('pending_authorization', 'authorized', 'executed', 'rejected')),
  requested_by UUID NOT NULL,
  authorized_by UUID,
  authorized_at TIMESTAMPTZ,
  provider_payout_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

-- Enforce FORCED RLS on all Migration 049 tables
DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'billing.payment_provider_accounts',
    'billing.payment_provider_provisioning_ops',
    'school_finance.chart_of_accounts',
    'school_finance.journal_entries',
    'school_finance.journal_lines',
    'school_finance.expenses',
    'school_finance.payroll_runs',
    'school_finance.disbursements'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
       USING (tenant_id::text = production.current_tenant_id() OR production.is_verified_control_plane_context())
       WITH CHECK (tenant_id::text = production.current_tenant_id() OR production.is_verified_control_plane_context())',
      tbl
    );
  END LOOP;
END $$;

INSERT INTO production.permissions (code, description) VALUES
  ('payment_connectivity.read', 'Read school payment provider connectivity status and health'),
  ('payment_connectivity.provision', 'Dispatch PIAM-approved payment provider onboarding and credential operations'),
  ('payment_connectivity.manage', 'Suspend, rotate, or revoke school payment provider connections'),
  ('school_finance.accounting.read', 'Read school Chart of Accounts and general ledger journals'),
  ('school_finance.accounting.post', 'Post balanced double-entry journals and reversals'),
  ('school_finance.expenses.manage', 'Create and submit school expenses'),
  ('school_finance.expenses.approve', 'Approve and post school expenses'),
  ('school_finance.payroll.manage', 'Prepare school staff payroll runs and disbursement requests'),
  ('school_finance.payroll.approve', 'Authorize school payroll runs and financial disbursements'),
  ('school_finance.statements.read', 'Generate Trial Balance, Income Statement, and Balance Sheet reports')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  ('tenant_admin', 'payment_connectivity.read'),
  ('proprietor', 'payment_connectivity.read'),
  ('proprietor', 'school_finance.accounting.read'),
  ('proprietor', 'school_finance.expenses.approve'),
  ('proprietor', 'school_finance.payroll.approve'),
  ('proprietor', 'school_finance.statements.read'),
  ('principal', 'school_finance.accounting.read'),
  ('principal', 'school_finance.expenses.approve'),
  ('principal', 'school_finance.statements.read'),
  ('bursar', 'school_finance.accounting.read'),
  ('bursar', 'school_finance.accounting.post'),
  ('bursar', 'school_finance.expenses.manage'),
  ('bursar', 'school_finance.payroll.manage'),
  ('bursar', 'school_finance.statements.read')
ON CONFLICT (role_code, permission_code) DO NOTHING;
