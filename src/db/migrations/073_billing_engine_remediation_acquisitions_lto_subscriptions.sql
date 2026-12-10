-- Migration 073: Billing Engine Remediation — One-Time Software Acquisitions,
-- Lease-to-Own Instalment Schedules & Equity Ledger, Recurring Subscription
-- Billing Idempotency, Payment Retry Tracking, and Immutable Ownership Records.
--
-- Strictly additive & reversible. Preserves all existing billing.* data and
-- maintains strict separation from independent school_finance.* bursary tables.
-- Do NOT execute automatically against production databases.

-- ---------------------------------------------------------------------------
-- 1. Extend billing.payment_obligations with commercial classification & links
-- ---------------------------------------------------------------------------
ALTER TABLE billing.payment_obligations
  ADD COLUMN IF NOT EXISTS obligation_category TEXT NOT NULL DEFAULT 'subscription'
    CHECK (obligation_category IN (
      'software_acquisition',
      'lease_to_own',
      'subscription',
      'continuous_service',
      'metered_consumption',
      'professional_services'
    )),
  ADD COLUMN IF NOT EXISTS acquisition_id UUID REFERENCES billing.software_acquisitions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS subscription_id UUID REFERENCES billing.subscriptions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS installment_id UUID,
  ADD COLUMN IF NOT EXISTS continuous_service_id UUID,
  ADD COLUMN IF NOT EXISTS billing_period_key TEXT,
  ADD COLUMN IF NOT EXISTS amount_paid_minor BIGINT NOT NULL DEFAULT 0 CHECK (amount_paid_minor >= 0),
  ADD COLUMN IF NOT EXISTS outstanding_minor BIGINT NOT NULL DEFAULT 0 CHECK (outstanding_minor >= 0),
  ADD COLUMN IF NOT EXISTS calculation_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(calculation_snapshot) = 'object');

-- Allow partially_paid & refunded statuses on payment_obligations while preserving existing values
ALTER TABLE billing.payment_obligations
  DROP CONSTRAINT IF EXISTS payment_obligations_status_check;

ALTER TABLE billing.payment_obligations
  ADD CONSTRAINT payment_obligations_status_check
  CHECK (status IN ('open', 'partially_paid', 'paid', 'cancelled', 'overdue', 'refunded'));

CREATE INDEX IF NOT EXISTS billing_payment_obligations_tenant_category_idx
  ON billing.payment_obligations (tenant_id, obligation_category, status, due_at);

CREATE UNIQUE INDEX IF NOT EXISTS billing_payment_obligations_sub_period_unique
  ON billing.payment_obligations (tenant_id, subscription_id, billing_period_key)
  WHERE subscription_id IS NOT NULL
    AND billing_period_key IS NOT NULL
    AND status <> 'cancelled';

-- ---------------------------------------------------------------------------
-- 2. Extend billing.invoices with billing period idempotency & snapshots
-- ---------------------------------------------------------------------------
ALTER TABLE billing.invoices
  ADD COLUMN IF NOT EXISTS obligation_category TEXT NOT NULL DEFAULT 'subscription'
    CHECK (obligation_category IN (
      'software_acquisition',
      'lease_to_own',
      'subscription',
      'continuous_service',
      'metered_consumption',
      'professional_services'
    )),
  ADD COLUMN IF NOT EXISTS billing_period_key TEXT,
  ADD COLUMN IF NOT EXISTS installment_id UUID,
  ADD COLUMN IF NOT EXISTS amount_paid_minor BIGINT NOT NULL DEFAULT 0 CHECK (amount_paid_minor >= 0),
  ADD COLUMN IF NOT EXISTS calculation_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(calculation_snapshot) = 'object'),
  ADD COLUMN IF NOT EXISTS reconciled_at TIMESTAMPTZ;

ALTER TABLE billing.invoices
  DROP CONSTRAINT IF EXISTS invoices_status_check;

ALTER TABLE billing.invoices
  ADD CONSTRAINT invoices_status_check
  CHECK (status IN ('open', 'partially_paid', 'paid', 'void', 'overdue', 'refunded'));

-- Prevent duplicate recurring invoices for the same subscription and billing period
CREATE UNIQUE INDEX IF NOT EXISTS billing_invoices_subscription_period_unique
  ON billing.invoices (tenant_id, subscription_id, billing_period_key)
  WHERE subscription_id IS NOT NULL
    AND billing_period_key IS NOT NULL
    AND status <> 'void';

CREATE INDEX IF NOT EXISTS billing_invoices_tenant_category_status_idx
  ON billing.invoices (tenant_id, obligation_category, status, due_at);

-- ---------------------------------------------------------------------------
-- 3. Extend billing.software_acquisitions to separate activation vs ownership
--    and persist full Lease-to-Own amortization state
-- ---------------------------------------------------------------------------
ALTER TABLE billing.software_acquisitions
  ADD COLUMN IF NOT EXISTS activation_status TEXT NOT NULL DEFAULT 'inactive'
    CHECK (activation_status IN ('inactive', 'trial_active', 'active', 'suspended', 'revoked')),
  ADD COLUMN IF NOT EXISTS commencement_date DATE,
  ADD COLUMN IF NOT EXISTS expected_ownership_transfer_date DATE,
  ADD COLUMN IF NOT EXISTS total_installments_due INTEGER NOT NULL DEFAULT 0 CHECK (total_installments_due >= 0),
  ADD COLUMN IF NOT EXISTS verified_amount_received_minor BIGINT NOT NULL DEFAULT 0 CHECK (verified_amount_received_minor >= 0),
  ADD COLUMN IF NOT EXISTS accumulated_equity_minor BIGINT NOT NULL DEFAULT 0 CHECK (accumulated_equity_minor >= 0),
  ADD COLUMN IF NOT EXISTS accumulated_equity_bps INTEGER NOT NULL DEFAULT 0 CHECK (accumulated_equity_bps BETWEEN 0 AND 10000),
  ADD COLUMN IF NOT EXISTS escrow_release_status TEXT NOT NULL DEFAULT 'locked_in_escrow'
    CHECK (escrow_release_status IN ('locked_in_escrow', 'partial_escrow_audit', 'released_to_client')),
  ADD COLUMN IF NOT EXISTS overpaid_credit_minor BIGINT NOT NULL DEFAULT 0 CHECK (overpaid_credit_minor >= 0);

-- ---------------------------------------------------------------------------
-- 4. Lease-to-Own Instalment Schedule Table (idempotent per contract & sequence)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.lease_to_own_installments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  acquisition_id UUID NOT NULL REFERENCES billing.software_acquisitions(id) ON DELETE RESTRICT,
  installment_number INTEGER NOT NULL CHECK (installment_number >= 1),
  due_date DATE NOT NULL,
  grace_expires_at DATE NOT NULL,
  amount_due_minor BIGINT NOT NULL CHECK (amount_due_minor > 0),
  amount_paid_minor BIGINT NOT NULL DEFAULT 0 CHECK (amount_paid_minor >= 0),
  outstanding_minor BIGINT NOT NULL CHECK (outstanding_minor >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'invoiced', 'partially_paid', 'paid', 'overdue', 'settled_early', 'waived', 'cancelled')),
  invoice_id UUID REFERENCES billing.invoices(id) ON DELETE SET NULL,
  obligation_id UUID REFERENCES billing.payment_obligations(id) ON DELETE SET NULL,
  latest_transaction_id UUID REFERENCES billing.payment_transactions(id) ON DELETE SET NULL,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, acquisition_id, installment_number),
  CHECK (amount_paid_minor + outstanding_minor >= amount_due_minor OR status IN ('settled_early', 'waived', 'cancelled'))
);

CREATE INDEX IF NOT EXISTS billing_lto_installments_contract_status_idx
  ON billing.lease_to_own_installments (tenant_id, acquisition_id, status, due_date);

-- ---------------------------------------------------------------------------
-- 5. Immutable Software Acquisition Ownership Records (One-Time & LTO Buyout)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.acquisition_ownership_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id UUID,
  acquisition_id UUID NOT NULL REFERENCES billing.software_acquisitions(id) ON DELETE RESTRICT,
  invoice_id UUID NOT NULL REFERENCES billing.invoices(id) ON DELETE RESTRICT,
  settlement_record_id UUID NOT NULL REFERENCES billing.settlement_records(id) ON DELETE RESTRICT,
  transaction_ids UUID[] NOT NULL CHECK (cardinality(transaction_ids) >= 1),
  amount_settled_minor BIGINT NOT NULL CHECK (amount_settled_minor > 0),
  currency CHAR(3) NOT NULL DEFAULT 'NGN',
  verified_settlement_at TIMESTAMPTZ NOT NULL,
  ownership_status TEXT NOT NULL CHECK (ownership_status IN ('ownership_transferred', 'perpetual_licence_granted')),
  licence_status TEXT NOT NULL CHECK (licence_status IN ('perpetual_active', 'perpetual_on_premise_released')),
  certificate_number TEXT NOT NULL UNIQUE,
  escrow_release_status TEXT NOT NULL DEFAULT 'released_to_client'
    CHECK (escrow_release_status IN ('released_to_client', 'not_applicable')),
  audit_reference UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, acquisition_id)
);

CREATE INDEX IF NOT EXISTS billing_acquisition_ownership_tenant_idx
  ON billing.acquisition_ownership_records (tenant_id, verified_settlement_at DESC);

DROP TRIGGER IF EXISTS billing_acquisition_ownership_immutable ON billing.acquisition_ownership_records;
CREATE TRIGGER billing_acquisition_ownership_immutable
  BEFORE UPDATE OR DELETE ON billing.acquisition_ownership_records
  FOR EACH ROW EXECUTE FUNCTION billing.reject_immutable_record_mutation();

-- ---------------------------------------------------------------------------
-- 6. Extend billing.subscriptions for monthly/annual/custom intervals,
--    grace periods, retries, suspension, reactivation, and proration
-- ---------------------------------------------------------------------------
ALTER TABLE billing.subscriptions
  DROP CONSTRAINT IF EXISTS subscriptions_payment_schedule_check;

ALTER TABLE billing.subscriptions
  ADD CONSTRAINT subscriptions_payment_schedule_check
  CHECK (payment_schedule IN (
    'monthly',
    'annual',
    'annual_upfront',
    'three_academic_terms',
    'monthly_instalments_4_per_term',
    'custom_contract'
  ));

ALTER TABLE billing.subscriptions
  ADD COLUMN IF NOT EXISTS billing_interval TEXT NOT NULL DEFAULT 'three_academic_terms'
    CHECK (billing_interval IN ('monthly', 'annual', 'three_academic_terms', 'monthly_instalments_4_per_term', 'custom_contract')),
  ADD COLUMN IF NOT EXISTS custom_interval_days INTEGER CHECK (custom_interval_days IS NULL OR custom_interval_days BETWEEN 7 AND 730),
  ADD COLUMN IF NOT EXISTS grace_period_days INTEGER NOT NULL DEFAULT 14 CHECK (grace_period_days BETWEEN 0 AND 90),
  ADD COLUMN IF NOT EXISTS grace_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reactivated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS next_billing_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  ADD COLUMN IF NOT EXISTS last_payment_failure_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS proration_credit_minor BIGINT NOT NULL DEFAULT 0 CHECK (proration_credit_minor >= 0);

CREATE INDEX IF NOT EXISTS billing_subscriptions_next_billing_idx
  ON billing.subscriptions (tenant_id, status, next_billing_at);

-- ---------------------------------------------------------------------------
-- 7. Scheduled Recurring Billing Runs & Failed-Payment Retry Tracking
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.subscription_billing_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_key TEXT NOT NULL UNIQUE,
  as_of_date DATE NOT NULL,
  subscriptions_evaluated INTEGER NOT NULL DEFAULT 0 CHECK (subscriptions_evaluated >= 0),
  invoices_generated INTEGER NOT NULL DEFAULT 0 CHECK (invoices_generated >= 0),
  retries_processed INTEGER NOT NULL DEFAULT 0 CHECK (retries_processed >= 0),
  suspensions_applied INTEGER NOT NULL DEFAULT 0 CHECK (suspensions_applied >= 0),
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('running', 'completed', 'partial_failure', 'failed')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS billing.payment_retry_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  obligation_id UUID NOT NULL REFERENCES billing.payment_obligations(id) ON DELETE CASCADE,
  invoice_id UUID REFERENCES billing.invoices(id) ON DELETE SET NULL,
  subscription_id UUID REFERENCES billing.subscriptions(id) ON DELETE SET NULL,
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
  failure_category TEXT NOT NULL CHECK (failure_category IN ('transient_provider_error', 'insufficient_funds', 'card_declined', 'verification_timeout', 'other')),
  provider_error_code TEXT,
  next_retry_at TIMESTAMPTZ,
  grace_expires_at TIMESTAMPTZ,
  notification_sent BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'retrying', 'recovered', 'exhausted', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, obligation_id, attempt_number)
);

CREATE INDEX IF NOT EXISTS billing_payment_retry_tenant_status_idx
  ON billing.payment_retry_attempts (tenant_id, status, next_retry_at);

-- ---------------------------------------------------------------------------
-- 8. Extend billing.refund_records for provider status verification & linkage
-- ---------------------------------------------------------------------------
ALTER TABLE billing.refund_records
  ADD COLUMN IF NOT EXISTS provider_refund_status TEXT,
  ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reversal_applied BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS acquisition_id UUID REFERENCES billing.software_acquisitions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS subscription_id UUID REFERENCES billing.subscriptions(id) ON DELETE SET NULL;

-- ---------------------------------------------------------------------------
-- 9. Enforce Row-Level Security (FORCE RLS) on all new tenant-scoped tables
-- ---------------------------------------------------------------------------
DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'billing.lease_to_own_installments',
    'billing.acquisition_ownership_records',
    'billing.payment_retry_attempts'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS billing_tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY billing_tenant_isolation ON %s
       USING (
         tenant_id::text = production.current_tenant_id()
         OR current_setting(''app.billing_tenant_id'', true) = tenant_id::text
         OR current_setting(''app.tenant_id'', true) = tenant_id::text
         OR current_setting(''app.billing_role'', true) = ''platform_admin''
       )
       WITH CHECK (
         tenant_id::text = production.current_tenant_id()
         OR current_setting(''app.billing_tenant_id'', true) = tenant_id::text
         OR current_setting(''app.tenant_id'', true) = tenant_id::text
         OR current_setting(''app.billing_role'', true) = ''platform_admin''
       )',
      tbl
    );
  END LOOP;
END $$;
