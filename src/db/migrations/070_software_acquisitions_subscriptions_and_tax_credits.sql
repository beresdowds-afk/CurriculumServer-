-- Migration 070: Software Acquisitions (One-Time & Lease-to-Own), Subscriptions,
-- Academic Term & 4-Per-Term Monthly Instalment Schedules, Multi-Line Invoices,
-- Withholding Tax (WHT) Credits & Student Capacity Over-Limit Tracking.
-- Strictly additive & preserves all historical contracts and invoices.

CREATE OR REPLACE FUNCTION billing.reject_signed_contract_rewrite()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.signed_price_snapshot IS DISTINCT FROM NEW.signed_price_snapshot THEN
    RAISE EXCEPTION 'Signed commercial price snapshot is immutable and cannot be rewritten by subsequent price book changes';
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 1. Software Acquisition Agreements (One-Time Outright Purchase & Lease-to-Own)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.software_acquisitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID,
  application_instance_id UUID,
  acquisition_type TEXT NOT NULL CHECK (acquisition_type IN ('one_time_purchase', 'lease_to_own')),
  status TEXT NOT NULL DEFAULT 'pending_payment'
    CHECK (status IN ('draft', 'pending_payment', 'active', 'in_grace', 'defaulted', 'completed_owned', 'cancelled')),
  price_book_version_id UUID REFERENCES billing.price_book_versions(id) ON DELETE RESTRICT,
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  suites_purchased TEXT[] NOT NULL DEFAULT '{}'::text[],
  optional_features_purchased TEXT[] NOT NULL DEFAULT '{}'::text[],
  acquisition_price_minor BIGINT NOT NULL CHECK (acquisition_price_minor >= 0),
  initial_deposit_minor BIGINT NOT NULL DEFAULT 0 CHECK (initial_deposit_minor >= 0),
  amount_paid_minor BIGINT NOT NULL DEFAULT 0 CHECK (amount_paid_minor >= 0),
  remaining_balance_minor BIGINT NOT NULL DEFAULT 0 CHECK (remaining_balance_minor >= 0),
  instalment_amount_minor BIGINT CHECK (instalment_amount_minor IS NULL OR instalment_amount_minor >= 0),
  instalment_frequency TEXT CHECK (instalment_frequency IS NULL OR instalment_frequency IN ('monthly', 'per_term', 'quarterly', 'annual')),
  lease_duration_months INTEGER CHECK (lease_duration_months IS NULL OR lease_duration_months BETWEEN 6 AND 60),
  instalments_paid_count INTEGER NOT NULL DEFAULT 0 CHECK (instalments_paid_count >= 0),
  grace_period_days INTEGER NOT NULL DEFAULT 14 CHECK (grace_period_days BETWEEN 0 AND 90),
  late_payment_fee_bps INTEGER NOT NULL DEFAULT 0 CHECK (late_payment_fee_bps BETWEEN 0 AND 2000),
  early_settlement_discount_bps INTEGER NOT NULL DEFAULT 1000 CHECK (early_settlement_discount_bps BETWEEN 0 AND 3000),
  licence_conditions TEXT NOT NULL,
  ownership_entitlement_status TEXT NOT NULL DEFAULT 'pending_fulfilment'
    CHECK (ownership_entitlement_status IN ('pending_fulfilment', 'lease_equity_accruing', 'perpetual_use_granted', 'ownership_transferred')),
  perpetual_certificate_id TEXT,
  continuous_services_excluded_ack BOOLEAN NOT NULL DEFAULT true CHECK (continuous_services_excluded_ack = true),
  acquisition_date TIMESTAMPTZ,
  ownership_granted_at TIMESTAMPTZ,
  signed_price_snapshot JSONB NOT NULL CHECK (jsonb_typeof(signed_price_snapshot) = 'object'),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS billing_software_acquisitions_tenant_idx
  ON billing.software_acquisitions (tenant_id, acquisition_type, status);

DROP TRIGGER IF EXISTS software_acquisitions_snapshot_immutable ON billing.software_acquisitions;
CREATE TRIGGER software_acquisitions_snapshot_immutable
  BEFORE UPDATE ON billing.software_acquisitions
  FOR EACH ROW EXECUTE FUNCTION billing.reject_signed_contract_rewrite();

CREATE TABLE IF NOT EXISTS billing.software_acquisition_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  acquisition_id UUID NOT NULL REFERENCES billing.software_acquisitions(id) ON DELETE RESTRICT,
  invoice_id UUID REFERENCES billing.invoices(id) ON DELETE RESTRICT,
  payment_kind TEXT NOT NULL CHECK (payment_kind IN ('one_time_full', 'initial_deposit', 'lease_instalment', 'early_settlement', 'approved_adjustment')),
  instalment_number INTEGER CHECK (instalment_number IS NULL OR instalment_number >= 1),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  payment_reference TEXT NOT NULL,
  approved_by TEXT,
  notes TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 2. Recurring Subscription Agreements & Linked Instalment Schedules
--    (Annual Upfront -10%, Three Academic Terms 100%, 4 Monthly Instalments/Term +5%)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  school_id UUID,
  application_instance_id UUID,
  academic_calendar_id UUID REFERENCES billing.academic_billing_calendars(id) ON DELETE RESTRICT,
  price_book_version_id UUID REFERENCES billing.price_book_versions(id) ON DELETE RESTRICT,
  payment_schedule TEXT NOT NULL CHECK (payment_schedule IN (
    'annual_upfront', 'three_academic_terms', 'monthly_instalments_4_per_term'
  )),
  status TEXT NOT NULL DEFAULT 'pending_payment'
    CHECK (status IN ('draft', 'pending_payment', 'active', 'grace_period', 'suspended', 'cancelled', 'expired')),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  student_capacity_tier_code TEXT NOT NULL DEFAULT 'tier_500',
  licensed_student_capacity INTEGER NOT NULL DEFAULT 500 CHECK (licensed_student_capacity > 0),
  base_three_term_minor BIGINT NOT NULL CHECK (base_three_term_minor >= 0),
  multi_suite_discount_minor BIGINT NOT NULL DEFAULT 0 CHECK (multi_suite_discount_minor >= 0),
  annual_discount_bps INTEGER NOT NULL DEFAULT 0 CHECK (annual_discount_bps BETWEEN 0 AND 5000),
  annual_discount_minor BIGINT NOT NULL DEFAULT 0 CHECK (annual_discount_minor >= 0),
  instalment_surcharge_bps INTEGER NOT NULL DEFAULT 0 CHECK (instalment_surcharge_bps BETWEEN 0 AND 3000),
  instalment_surcharge_minor BIGINT NOT NULL DEFAULT 0 CHECK (instalment_surcharge_minor >= 0),
  schedule_total_minor BIGINT NOT NULL CHECK (schedule_total_minor >= 0),
  auto_renew BOOLEAN NOT NULL DEFAULT true,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ends_at TIMESTAMPTZ NOT NULL,
  signed_price_snapshot JSONB NOT NULL CHECK (jsonb_typeof(signed_price_snapshot) = 'object'),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);

CREATE INDEX IF NOT EXISTS billing_subscriptions_tenant_idx
  ON billing.subscriptions (tenant_id, status);

DROP TRIGGER IF EXISTS subscriptions_snapshot_immutable ON billing.subscriptions;
CREATE TRIGGER subscriptions_snapshot_immutable
  BEFORE UPDATE ON billing.subscriptions
  FOR EACH ROW EXECUTE FUNCTION billing.reject_signed_contract_rewrite();

CREATE TABLE IF NOT EXISTS billing.subscription_suites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  subscription_id UUID NOT NULL REFERENCES billing.subscriptions(id) ON DELETE CASCADE,
  suite_id TEXT NOT NULL CHECK (suite_id IN ('administration', 'teaching', 'assessment', 'accounts_billing', 'logistics_support')),
  is_primary_suite BOOLEAN NOT NULL DEFAULT false,
  three_term_price_minor BIGINT NOT NULL CHECK (three_term_price_minor >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending_payment', 'active', 'scheduled_removal', 'removed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, suite_id)
);

CREATE TABLE IF NOT EXISTS billing.subscription_optional_features (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  subscription_id UUID NOT NULL REFERENCES billing.subscriptions(id) ON DELETE CASCADE,
  feature_id TEXT NOT NULL,
  parent_suite_id TEXT,
  included_via_suite_id TEXT,
  three_term_price_minor BIGINT NOT NULL DEFAULT 0 CHECK (three_term_price_minor >= 0),
  included_usage_allowance BIGINT NOT NULL DEFAULT 0 CHECK (included_usage_allowance >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending_payment', 'active', 'included_in_suite', 'removed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, feature_id)
);

CREATE TABLE IF NOT EXISTS billing.subscription_instalments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  subscription_id UUID NOT NULL REFERENCES billing.subscriptions(id) ON DELETE CASCADE,
  academic_term_id UUID REFERENCES billing.academic_terms(id) ON DELETE SET NULL,
  term_number INTEGER CHECK (term_number IS NULL OR term_number IN (1, 2, 3)),
  instalment_sequence INTEGER NOT NULL CHECK (instalment_sequence BETWEEN 1 AND 12),
  total_instalments INTEGER NOT NULL CHECK (total_instalments IN (1, 3, 12)),
  label TEXT NOT NULL,
  principal_minor BIGINT NOT NULL CHECK (principal_minor >= 0),
  surcharge_minor BIGINT NOT NULL DEFAULT 0 CHECK (surcharge_minor >= 0),
  discount_minor BIGINT NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  amount_due_minor BIGINT NOT NULL CHECK (amount_due_minor >= 0),
  due_date DATE NOT NULL,
  grace_expires_at DATE NOT NULL,
  invoice_id UUID REFERENCES billing.invoices(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'invoiced', 'paid', 'overdue', 'in_grace', 'waived', 'cancelled')),
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, instalment_sequence)
);

-- ---------------------------------------------------------------------------
-- 3. Multi-Line Invoice Items & Additive Columns on billing.invoices
-- ---------------------------------------------------------------------------
ALTER TABLE billing.invoices
  ADD COLUMN IF NOT EXISTS invoice_category TEXT NOT NULL DEFAULT 'subscription'
    CHECK (invoice_category IN (
      'software_acquisition', 'lease_to_own', 'subscription', 'metered_consumption',
      'continuous_services', 'infrastructure', 'professional_services', 'capacity_upgrade', 'wallet_topup', 'mixed'
    )),
  ADD COLUMN IF NOT EXISTS acquisition_id UUID REFERENCES billing.software_acquisitions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS subscription_id UUID REFERENCES billing.subscriptions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS academic_term_id UUID REFERENCES billing.academic_terms(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS price_book_version_id UUID REFERENCES billing.price_book_versions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS subtotal_minor BIGINT NOT NULL DEFAULT 0 CHECK (subtotal_minor >= 0),
  ADD COLUMN IF NOT EXISTS discount_minor BIGINT NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  ADD COLUMN IF NOT EXISTS vat_minor BIGINT NOT NULL DEFAULT 0 CHECK (vat_minor >= 0),
  ADD COLUMN IF NOT EXISTS wht_deducted_minor BIGINT NOT NULL DEFAULT 0 CHECK (wht_deducted_minor >= 0);

CREATE TABLE IF NOT EXISTS billing.invoice_line_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  invoice_id UUID NOT NULL REFERENCES billing.invoices(id) ON DELETE CASCADE,
  line_order INTEGER NOT NULL DEFAULT 1,
  line_category TEXT NOT NULL CHECK (line_category IN (
    'software_acquisition',
    'lease_to_own_instalment',
    'suite_subscription',
    'optional_feature_subscription',
    'annual_discount',
    'multi_suite_discount',
    'instalment_surcharge',
    'metered_consumption',
    'communication_service',
    'domain_service',
    'vehicle_tracking',
    'infrastructure_hosting',
    'professional_service',
    'student_capacity_upgrade',
    'vat_tax',
    'credit_adjustment'
  )),
  service_id TEXT,
  description TEXT NOT NULL,
  quantity NUMERIC(18, 4) NOT NULL DEFAULT 1,
  unit TEXT NOT NULL DEFAULT 'unit',
  unit_price_minor BIGINT NOT NULL,
  line_amount_minor BIGINT NOT NULL,
  tax_classification TEXT NOT NULL DEFAULT 'taxable_standard'
    CHECK (tax_classification IN ('taxable_standard', 'exempt', 'zero_rated', 'tax_line')),
  vat_rate_bps INTEGER NOT NULL DEFAULT 0,
  vat_amount_minor BIGINT NOT NULL DEFAULT 0,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS billing_invoice_line_items_invoice_idx
  ON billing.invoice_line_items (tenant_id, invoice_id, line_order);

-- ---------------------------------------------------------------------------
-- 4. Nigerian Withholding Tax (WHT) Credit Receivable & Reconciliation Ledger
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.wht_credits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  invoice_id UUID NOT NULL REFERENCES billing.invoices(id) ON DELETE RESTRICT,
  tax_rule_id UUID REFERENCES billing.tax_policy_rules(id) ON DELETE RESTRICT,
  customer_wht_status TEXT NOT NULL CHECK (customer_wht_status IN ('wht_deducting_entity', 'exempt_entity', 'standard_non_deducting')),
  transaction_classification TEXT NOT NULL,
  wht_rate_bps INTEGER NOT NULL CHECK (wht_rate_bps BETWEEN 0 AND 2000),
  gross_invoice_minor BIGINT NOT NULL CHECK (gross_invoice_minor > 0),
  vat_minor BIGINT NOT NULL DEFAULT 0 CHECK (vat_minor >= 0),
  wht_deduction_minor BIGINT NOT NULL CHECK (wht_deduction_minor >= 0),
  cash_received_minor BIGINT NOT NULL CHECK (cash_received_minor >= 0),
  wht_credit_receivable_minor BIGINT NOT NULL CHECK (wht_credit_receivable_minor >= 0),
  certificate_number TEXT,
  remittance_evidence_ref TEXT,
  reconciliation_status TEXT NOT NULL DEFAULT 'pending_certificate'
    CHECK (reconciliation_status IN ('pending_certificate', 'certificate_submitted', 'verified_credit_note', 'disputed', 'written_off')),
  effective_date DATE NOT NULL DEFAULT CURRENT_DATE,
  verified_by TEXT,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (cash_received_minor + wht_deduction_minor = gross_invoice_minor)
);

CREATE INDEX IF NOT EXISTS billing_wht_credits_tenant_status_idx
  ON billing.wht_credits (tenant_id, reconciliation_status);

-- ---------------------------------------------------------------------------
-- 5. Student Capacity Soft Over-Limit Events & Automatic Next-Term Upgrades
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.student_capacity_overage_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  subscription_id UUID REFERENCES billing.subscriptions(id) ON DELETE SET NULL,
  licensed_capacity INTEGER NOT NULL CHECK (licensed_capacity > 0),
  soft_grace_limit INTEGER NOT NULL CHECK (soft_grace_limit >= licensed_capacity),
  recorded_student_count INTEGER NOT NULL CHECK (recorded_student_count > licensed_capacity),
  over_limit_student_count INTEGER NOT NULL CHECK (over_limit_student_count > 0),
  threshold_exceeded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  notice_sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  notice_recipients TEXT[] NOT NULL DEFAULT '{}'::text[],
  grace_expires_at TIMESTAMPTZ NOT NULL,
  next_tier_code TEXT NOT NULL,
  next_tier_capacity INTEGER,
  next_tier_price_minor BIGINT NOT NULL CHECK (next_tier_price_minor >= 0),
  next_term_upgrade_invoice_id UUID REFERENCES billing.invoices(id) ON DELETE SET NULL,
  enrolment_blocked BOOLEAN NOT NULL DEFAULT false CHECK (enrolment_blocked = false),
  status TEXT NOT NULL DEFAULT 'notice_sent'
    CHECK (status IN ('notice_sent', 'upgrade_invoiced', 'upgraded', 'exception_requested', 'exception_approved', 'resolved')),
  exception_reason TEXT,
  exception_approved_by TEXT,
  exception_approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS billing_student_overage_tenant_idx
  ON billing.student_capacity_overage_events (tenant_id, status);

-- ---------------------------------------------------------------------------
-- 6. Forced Row-Level Security on All New Tenant-Scoped Tables
-- ---------------------------------------------------------------------------
DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'billing.software_acquisitions',
    'billing.software_acquisition_payments',
    'billing.subscriptions',
    'billing.subscription_suites',
    'billing.subscription_optional_features',
    'billing.subscription_instalments',
    'billing.invoice_line_items',
    'billing.wht_credits',
    'billing.student_capacity_overage_events'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS billing_tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY billing_tenant_isolation ON %s
       USING (
         current_setting(''app.billing_tenant_id'', true) = tenant_id::text
         OR current_setting(''app.tenant_id'', true) = tenant_id::text
         OR current_setting(''app.billing_role'', true) = ''platform_admin''
       )
       WITH CHECK (
         current_setting(''app.billing_tenant_id'', true) = tenant_id::text
         OR current_setting(''app.tenant_id'', true) = tenant_id::text
         OR current_setting(''app.billing_role'', true) = ''platform_admin''
       )',
      tbl
    );
  END LOOP;
END $$;
