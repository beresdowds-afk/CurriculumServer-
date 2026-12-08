-- Migration 069: Authoritative Administrable Price Book, Draft NGN Catalogue,
-- Academic Billing Calendar, Multi-Suite Discounts, Student Capacity Policy & Nigerian Tax Policy.
-- Strictly additive & backward-compatible with migrations 007 and 020.

CREATE SCHEMA IF NOT EXISTS billing;

CREATE OR REPLACE FUNCTION billing.reject_price_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'billing.% is append-only and cannot be updated or deleted', TG_TABLE_NAME;
END;
$$;

-- ---------------------------------------------------------------------------
-- 1. Authoritative Price Book Versions (Maker-Checker Dual Approval)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.price_book_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version_code TEXT NOT NULL UNIQUE,
  market_code TEXT NOT NULL DEFAULT 'NG',
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'pending_approval', 'approved', 'published', 'archived')),
  annual_discount_bps INTEGER NOT NULL DEFAULT 1000 CHECK (annual_discount_bps BETWEEN 0 AND 5000),
  monthly_instalment_surcharge_bps INTEGER NOT NULL DEFAULT 500 CHECK (monthly_instalment_surcharge_bps BETWEEN 0 AND 3000),
  monthly_instalments_per_term INTEGER NOT NULL DEFAULT 4 CHECK (monthly_instalments_per_term BETWEEN 1 AND 6),
  terms_per_academic_year INTEGER NOT NULL DEFAULT 3 CHECK (terms_per_academic_year BETWEEN 1 AND 4),
  rounding_policy TEXT NOT NULL DEFAULT 'final_instalment_adjustment'
    CHECK (rounding_policy IN ('final_instalment_adjustment', 'round_up_nearest_100', 'exact_minor')),
  effective_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  effective_to TIMESTAMPTZ,
  change_reason TEXT NOT NULL DEFAULT 'Initial Nigeria NGN commercial price book draft',
  created_by TEXT NOT NULL,
  submitted_by TEXT,
  submitted_at TIMESTAMPTZ,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  CHECK (approved_by IS NULL OR approved_by <> created_by)
);

-- ---------------------------------------------------------------------------
-- 2. Editable Price Book Items (Covers all 16 Commercial Price Categories)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.price_book_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  price_book_version_id UUID NOT NULL REFERENCES billing.price_book_versions(id) ON DELETE CASCADE,
  service_id TEXT NOT NULL,
  item_category TEXT NOT NULL CHECK (item_category IN (
    'software_acquisition',
    'lease_to_own',
    'application_suite',
    'optional_feature',
    'metered_consumption',
    'communication_service',
    'domain_service',
    'vehicle_tracking',
    'infrastructure_hosting',
    'professional_service',
    'student_capacity_tier'
  )),
  canonical_suite_id TEXT CHECK (canonical_suite_id IS NULL OR canonical_suite_id IN (
    'administration', 'teaching', 'assessment', 'accounts_billing', 'logistics_support'
  )),
  canonical_feature_id TEXT,
  parent_suite_id TEXT,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  billing_model TEXT NOT NULL CHECK (billing_model IN (
    'subscription', 'one_time', 'lease_to_own', 'metered', 'fixed_recurring', 'hybrid', 'prepaid_wallet', 'annual_renewal'
  )),
  billing_unit TEXT NOT NULL,
  billing_frequency TEXT NOT NULL CHECK (billing_frequency IN (
    'one_time', 'annual', 'three_terms', 'monthly_instalment_4_per_term', 'monthly', 'per_unit', 'per_vehicle_month', 'per_device_month', 'annual_renewal', 'custom_contract'
  )),
  amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (amount_minor >= 0),
  first_suite_min_minor BIGINT CHECK (first_suite_min_minor IS NULL OR first_suite_min_minor >= 0),
  additional_suite_minor BIGINT CHECK (additional_suite_minor IS NULL OR additional_suite_minor >= 0),
  three_term_price_minor BIGINT CHECK (three_term_price_minor IS NULL OR three_term_price_minor >= 0),
  annual_price_minor BIGINT CHECK (annual_price_minor IS NULL OR annual_price_minor >= 0),
  one_time_acquisition_minor BIGINT CHECK (one_time_acquisition_minor IS NULL OR one_time_acquisition_minor >= 0),
  lease_to_own_price_minor BIGINT CHECK (lease_to_own_price_minor IS NULL OR lease_to_own_price_minor >= 0),
  lease_deposit_bps INTEGER CHECK (lease_deposit_bps IS NULL OR lease_deposit_bps BETWEEN 0 AND 5000),
  lease_duration_months INTEGER CHECK (lease_duration_months IS NULL OR lease_duration_months BETWEEN 6 AND 60),
  estimated_provider_cost_minor BIGINT NOT NULL DEFAULT 0 CHECK (estimated_provider_cost_minor >= 0),
  included_allowance BIGINT NOT NULL DEFAULT 0 CHECK (included_allowance >= 0),
  overage_policy TEXT NOT NULL DEFAULT 'metered_postpaid'
    CHECK (overage_policy IN ('metered_postpaid', 'prepaid_wallet_debit', 'soft_grace_upgrade', 'hard_cap', 'not_applicable')),
  meter_id TEXT,
  provider_id TEXT,
  dependencies TEXT[] NOT NULL DEFAULT '{}'::text[],
  production_readiness TEXT NOT NULL DEFAULT 'production_ready'
    CHECK (production_readiness IN ('production_ready', 'beta_gated', 'requires_hardware_setup', 'coming_soon_blocked')),
  annual_discount_eligible BOOLEAN NOT NULL DEFAULT false,
  tax_classification TEXT NOT NULL DEFAULT 'taxable_standard'
    CHECK (tax_classification IN ('taxable_standard', 'exempt', 'zero_rated')),
  approval_status TEXT NOT NULL DEFAULT 'DRAFT — PENDING FINANCE SIGN-OFF'
    CHECK (approval_status IN ('DRAFT — PENDING FINANCE SIGN-OFF', 'APPROVED', 'PUBLISHED', 'ARCHIVED')),
  price_source TEXT NOT NULL DEFAULT 'draft_launch_estimate',
  effective_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  effective_to TIMESTAMPTZ,
  version_number INTEGER NOT NULL DEFAULT 1 CHECK (version_number >= 1),
  is_active BOOLEAN NOT NULL DEFAULT true,
  change_reason TEXT NOT NULL DEFAULT 'Initial catalogue entry',
  created_by TEXT NOT NULL DEFAULT 'system',
  approved_by TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (price_book_version_id, service_id)
);

CREATE INDEX IF NOT EXISTS billing_price_book_items_category_idx
  ON billing.price_book_items (price_book_version_id, item_category, is_active);

-- ---------------------------------------------------------------------------
-- 3. Multi-Suite Discount Rules & Promotional Offers
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.multi_suite_discount_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  price_book_version_id UUID NOT NULL REFERENCES billing.price_book_versions(id) ON DELETE CASCADE,
  min_suite_count INTEGER NOT NULL CHECK (min_suite_count BETWEEN 2 AND 5),
  max_suite_count INTEGER NOT NULL CHECK (max_suite_count BETWEEN 2 AND 5 AND max_suite_count >= min_suite_count),
  discount_mode TEXT NOT NULL DEFAULT 'automatic' CHECK (discount_mode IN ('automatic', 'offer_gated')),
  discount_type TEXT NOT NULL DEFAULT 'percentage_bps' CHECK (discount_type IN ('percentage_bps', 'fixed_minor')),
  discount_value BIGINT NOT NULL CHECK (discount_value >= 0),
  offer_code TEXT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  effective_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  effective_to TIMESTAMPTZ,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (price_book_version_id, min_suite_count, max_suite_count, discount_mode)
);

CREATE TABLE IF NOT EXISTS billing.promotional_offers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  price_book_version_id UUID REFERENCES billing.price_book_versions(id) ON DELETE SET NULL,
  code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  discount_type TEXT NOT NULL CHECK (discount_type IN ('percentage_bps', 'fixed_minor')),
  discount_value BIGINT NOT NULL CHECK (discount_value >= 0),
  applicable_categories TEXT[] NOT NULL DEFAULT ARRAY['application_suite', 'optional_feature'],
  allow_on_continuous_services BOOLEAN NOT NULL DEFAULT false,
  min_order_minor BIGINT NOT NULL DEFAULT 0 CHECK (min_order_minor >= 0),
  max_discount_minor BIGINT CHECK (max_discount_minor IS NULL OR max_discount_minor >= 0),
  usage_limit INTEGER CHECK (usage_limit IS NULL OR usage_limit > 0),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  effective_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  effective_to TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT NOT NULL DEFAULT 'system',
  approved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 4. Academic Billing Calendar (First, Second, Third Term)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.academic_billing_calendars (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_code TEXT NOT NULL DEFAULT 'NG',
  academic_year_label TEXT NOT NULL UNIQUE,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  renewal_date DATE NOT NULL,
  default_grace_period_days INTEGER NOT NULL DEFAULT 14 CHECK (default_grace_period_days BETWEEN 0 AND 90),
  invoice_lead_days INTEGER NOT NULL DEFAULT 14 CHECK (invoice_lead_days BETWEEN 0 AND 60),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (end_date > start_date)
);

CREATE TABLE IF NOT EXISTS billing.academic_terms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  calendar_id UUID NOT NULL REFERENCES billing.academic_billing_calendars(id) ON DELETE CASCADE,
  term_number INTEGER NOT NULL CHECK (term_number IN (1, 2, 3)),
  term_code TEXT NOT NULL CHECK (term_code IN ('first_term', 'second_term', 'third_term')),
  term_name TEXT NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  invoice_issue_date DATE NOT NULL,
  payment_due_date DATE NOT NULL,
  grace_period_days INTEGER NOT NULL DEFAULT 14 CHECK (grace_period_days BETWEEN 0 AND 90),
  monthly_instalment_count INTEGER NOT NULL DEFAULT 4 CHECK (monthly_instalment_count BETWEEN 1 AND 6),
  UNIQUE (calendar_id, term_number),
  UNIQUE (calendar_id, term_code),
  CHECK (end_date > start_date)
);

-- ---------------------------------------------------------------------------
-- 5. Nigerian Tax Policy Configuration (Effective-Dated VAT & WHT)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.tax_policy_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  jurisdiction_code TEXT NOT NULL DEFAULT 'NG',
  tax_type TEXT NOT NULL CHECK (tax_type IN ('VAT', 'WHT')),
  rule_code TEXT NOT NULL,
  transaction_classification TEXT NOT NULL,
  treatment TEXT NOT NULL CHECK (treatment IN ('taxable_standard', 'exempt', 'zero_rated', 'wht_applicable', 'wht_exempt')),
  rate_bps INTEGER NOT NULL CHECK (rate_bps BETWEEN 0 AND 5000),
  price_display_mode TEXT NOT NULL DEFAULT 'tax_exclusive' CHECK (price_display_mode IN ('tax_exclusive', 'tax_inclusive')),
  effective_from DATE NOT NULL,
  effective_to DATE,
  legal_instrument_ref TEXT NOT NULL,
  approval_status TEXT NOT NULL DEFAULT 'DRAFT — PENDING FINANCE SIGN-OFF'
    CHECK (approval_status IN ('DRAFT — PENDING FINANCE SIGN-OFF', 'APPROVED', 'PUBLISHED', 'ARCHIVED')),
  created_by TEXT NOT NULL DEFAULT 'system',
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (jurisdiction_code, tax_type, rule_code, effective_from),
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);

-- ---------------------------------------------------------------------------
-- 6. Student Capacity Tiers & Soft Over-Limit Grace Policy
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.student_capacity_tiers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  price_book_version_id UUID NOT NULL REFERENCES billing.price_book_versions(id) ON DELETE CASCADE,
  tier_code TEXT NOT NULL,
  tier_name TEXT NOT NULL,
  min_students INTEGER NOT NULL DEFAULT 1 CHECK (min_students >= 1),
  max_students INTEGER CHECK (max_students IS NULL OR max_students >= min_students),
  is_custom_enterprise BOOLEAN NOT NULL DEFAULT false,
  tier_multiplier_bps INTEGER NOT NULL DEFAULT 10000 CHECK (tier_multiplier_bps >= 5000),
  three_term_surcharge_minor BIGINT NOT NULL DEFAULT 0 CHECK (three_term_surcharge_minor >= 0),
  sort_order INTEGER NOT NULL DEFAULT 1,
  approval_status TEXT NOT NULL DEFAULT 'DRAFT — PENDING FINANCE SIGN-OFF'
    CHECK (approval_status IN ('DRAFT — PENDING FINANCE SIGN-OFF', 'APPROVED', 'PUBLISHED', 'ARCHIVED')),
  is_active BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (price_book_version_id, tier_code)
);

CREATE TABLE IF NOT EXISTS billing.student_overage_policy (
  id TEXT PRIMARY KEY DEFAULT 'default' CHECK (id = 'default'),
  soft_grace_buffer_bps INTEGER NOT NULL DEFAULT 500 CHECK (soft_grace_buffer_bps BETWEEN 0 AND 2500),
  min_notice_days INTEGER NOT NULL DEFAULT 14 CHECK (min_notice_days BETWEEN 7 AND 90),
  block_mid_term_enrolment BOOLEAN NOT NULL DEFAULT false CHECK (block_mid_term_enrolment = false),
  auto_generate_next_term_upgrade_invoice BOOLEAN NOT NULL DEFAULT true,
  require_exception_approval_for_waiver BOOLEAN NOT NULL DEFAULT true,
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO billing.student_overage_policy (id)
VALUES ('default')
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 7. Append-Only Price Change & Approval Audit Trail
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.price_change_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  price_book_version_id UUID REFERENCES billing.price_book_versions(id) ON DELETE SET NULL,
  target_category TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_name TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'price_created', 'price_updated', 'price_archived', 'version_created',
    'approval_submitted', 'version_approved', 'version_published',
    'tax_rule_updated', 'tax_rule_approved', 'discount_updated',
    'calendar_updated', 'overage_policy_updated'
  )),
  actor_id TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  change_reason TEXT NOT NULL,
  previous_snapshot JSONB,
  new_snapshot JSONB NOT NULL,
  impact_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS price_change_audit_logs_immutable ON billing.price_change_audit_logs;
CREATE TRIGGER price_change_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON billing.price_change_audit_logs
  FOR EACH ROW EXECUTE FUNCTION billing.reject_price_audit_mutation();

-- ---------------------------------------------------------------------------
-- 8. Backward-Compatible Expansion of 007 school_commercial_agreements
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c_name TEXT;
BEGIN
  IF to_regclass('production.school_commercial_agreements') IS NOT NULL THEN
    FOR c_name IN
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'production.school_commercial_agreements'::regclass
        AND contype = 'c'
        AND (pg_get_constraintdef(oid) LIKE '%commercial_model%' OR pg_get_constraintdef(oid) LIKE '%billing_interval%')
    LOOP
      EXECUTE format('ALTER TABLE production.school_commercial_agreements DROP CONSTRAINT IF EXISTS %I', c_name);
    END LOOP;

    ALTER TABLE production.school_commercial_agreements
      ADD CONSTRAINT school_commercial_agreements_commercial_model_check
      CHECK (commercial_model IN (
        'monthly', 'annual', 'lease_to_own',
        'one_time_purchase', 'subscription_annual', 'subscription_three_term', 'subscription_monthly_instalments'
      ));

    ALTER TABLE production.school_commercial_agreements
      ADD CONSTRAINT school_commercial_agreements_billing_interval_check
      CHECK (billing_interval IN (
        'month', 'year', 'lease', 'one_time', 'academic_term', 'monthly_instalment_4_per_term'
      ));
  END IF;
END $$;
