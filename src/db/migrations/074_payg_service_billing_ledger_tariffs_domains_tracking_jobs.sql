-- Migration 074: Pay-As-You-Go Service Billing Remediation
-- Extends the central Curriculum Server billing architecture (billing.*) with:
--   1. Versioned Tariff & Pricing Catalogue (billing.service_tariffs)
--   2. Central Service Consumption Ledger extensions (billing.commercial_usage_events + immutable reversals)
--   3. Domain Registration & Renewal Billing Registry (billing.domain_billing_registry + billing.domain_renewal_events)
--   4. Vehicle Tracking & School Bus Tracking Subscriptions (billing.vehicle_tracking_subscriptions + billing.vehicle_tracking_billing_periods)
--   5. Consolidated PAYG Invoice metadata & currency-separation guards on billing.invoices
--   6. Idempotent Scheduled Job Runner & Outbox Events (billing.payg_scheduled_jobs + billing.payg_outbox_events)
-- All monetary columns are integer minor units (BIGINT). Never uses floating-point arithmetic.
-- Strictly additive; preserves school_finance.* independence and enforces FORCED RLS.

-- ---------------------------------------------------------------------------
-- 1. Versioned Service Tariff Catalogue (Phase 7)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.service_tariffs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tariff_code TEXT NOT NULL,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  service_category TEXT NOT NULL CHECK (service_category IN (
    'sms',
    'whatsapp',
    'ai_consumption',
    'domain_registration',
    'domain_renewal',
    'vehicle_tracking',
    'school_bus_tracking',
    'cloud_storage',
    'other_approved_service'
  )),
  sub_category TEXT NOT NULL DEFAULT 'default',
  provider TEXT NOT NULL,
  unit TEXT NOT NULL,
  customer_selling_price_minor BIGINT NOT NULL CHECK (customer_selling_price_minor >= 0),
  provider_cost_minor BIGINT NOT NULL CHECK (provider_cost_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (length(currency) = 3),
  tax_treatment TEXT NOT NULL DEFAULT 'vat_standard' CHECK (tax_treatment IN ('vat_standard', 'vat_exempt', 'zero_rated')),
  vat_rate_bps INTEGER NOT NULL DEFAULT 750 CHECK (vat_rate_bps >= 0 AND vat_rate_bps <= 5000),
  included_allowance BIGINT NOT NULL DEFAULT 0 CHECK (included_allowance >= 0),
  overage_rate_minor BIGINT CHECK (overage_rate_minor IS NULL OR overage_rate_minor >= 0),
  minimum_charge_minor BIGINT NOT NULL DEFAULT 0 CHECK (minimum_charge_minor >= 0),
  tenant_id TEXT,
  contract_id TEXT,
  effective_start_date DATE NOT NULL,
  effective_end_date DATE,
  active BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (effective_end_date IS NULL OR effective_end_date >= effective_start_date),
  UNIQUE (tariff_code, version_number)
);

CREATE INDEX IF NOT EXISTS service_tariffs_lookup_idx
  ON billing.service_tariffs (service_category, sub_category, provider, currency, effective_start_date DESC)
  WHERE active = true;

-- ---------------------------------------------------------------------------
-- 2. Central Service Consumption Ledger Extensions (Phase 2 & Phase 3)
-- ---------------------------------------------------------------------------
ALTER TABLE billing.commercial_usage_events
  ADD COLUMN IF NOT EXISTS school_id TEXT,
  ADD COLUMN IF NOT EXISTS school_instance_id TEXT,
  ADD COLUMN IF NOT EXISTS service_category TEXT DEFAULT 'other_approved_service'
    CHECK (service_category IN (
      'sms',
      'whatsapp',
      'ai_consumption',
      'domain_registration',
      'domain_renewal',
      'vehicle_tracking',
      'school_bus_tracking',
      'cloud_storage',
      'other_approved_service'
    )),
  ADD COLUMN IF NOT EXISTS sub_category TEXT DEFAULT 'default',
  ADD COLUMN IF NOT EXISTS service_provider TEXT,
  ADD COLUMN IF NOT EXISTS resource_id TEXT,
  ADD COLUMN IF NOT EXISTS billing_period TEXT,
  ADD COLUMN IF NOT EXISTS tariff_version_id UUID REFERENCES billing.service_tariffs(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS tariff_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS provider_unit_cost_minor BIGINT NOT NULL DEFAULT 0 CHECK (provider_unit_cost_minor >= 0),
  ADD COLUMN IF NOT EXISTS provider_total_cost_minor BIGINT NOT NULL DEFAULT 0 CHECK (provider_total_cost_minor >= 0),
  ADD COLUMN IF NOT EXISTS customer_unit_price_minor BIGINT NOT NULL DEFAULT 0 CHECK (customer_unit_price_minor >= 0),
  ADD COLUMN IF NOT EXISTS customer_subtotal_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_treatment TEXT NOT NULL DEFAULT 'vat_standard'
    CHECK (tax_treatment IN ('vat_standard', 'vat_exempt', 'zero_rated')),
  ADD COLUMN IF NOT EXISTS vat_rate_bps INTEGER NOT NULL DEFAULT 750 CHECK (vat_rate_bps >= 0 AND vat_rate_bps <= 5000),
  ADD COLUMN IF NOT EXISTS vat_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS calculated_total_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'NGN',
  ADD COLUMN IF NOT EXISTS source_record_ref TEXT,
  ADD COLUMN IF NOT EXISTS provider_event_id TEXT,
  ADD COLUMN IF NOT EXISTS provider_statement_ref TEXT,
  ADD COLUMN IF NOT EXISTS delivery_status TEXT DEFAULT 'delivered',
  ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'verified'
    CHECK (verification_status IN ('unverified', 'verified', 'rejected')),
  ADD COLUMN IF NOT EXISTS billing_status TEXT NOT NULL DEFAULT 'unbilled'
    CHECK (billing_status IN ('unbilled', 'aggregated', 'invoiced', 'paid', 'reversed', 'non_billable')),
  ADD COLUMN IF NOT EXISTS consolidated_invoice_id UUID,
  ADD COLUMN IF NOT EXISTS reversal_of_event_id UUID,
  ADD COLUMN IF NOT EXISTS is_reversal BOOLEAN NOT NULL DEFAULT false;

-- Prevent duplicate provider usage ingestion per tenant + provider + provider_event_id
CREATE UNIQUE INDEX IF NOT EXISTS commercial_usage_events_provider_dedupe_idx
  ON billing.commercial_usage_events (tenant_id, service_provider, provider_event_id)
  WHERE service_provider IS NOT NULL AND provider_event_id IS NOT NULL AND is_reversal = false;

CREATE INDEX IF NOT EXISTS commercial_usage_events_billing_period_idx
  ON billing.commercial_usage_events (tenant_id, billing_period, currency, verification_status, billing_status);

-- Append-only protection: never physically delete consumption events (use reversals instead)
CREATE OR REPLACE FUNCTION billing.reject_consumption_delete()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Consumption ledger records in % are immutable; create a reversal entry instead of deleting.', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS commercial_usage_events_no_delete ON billing.commercial_usage_events;
CREATE TRIGGER commercial_usage_events_no_delete
  BEFORE DELETE ON billing.commercial_usage_events
  FOR EACH ROW EXECUTE FUNCTION billing.reject_consumption_delete();

-- ---------------------------------------------------------------------------
-- 3. Domain Registration & Renewal Billing Registry (Phase 4)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.domain_billing_registry (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  domain_name TEXT NOT NULL CHECK (domain_name = lower(domain_name) AND length(domain_name) BETWEEN 4 AND 253),
  tld TEXT NOT NULL,
  registrar TEXT NOT NULL,
  registration_date DATE,
  expiry_date DATE,
  renewal_period_months INTEGER NOT NULL DEFAULT 12 CHECK (renewal_period_months BETWEEN 12 AND 120),
  current_renewal_price_minor BIGINT NOT NULL CHECK (current_renewal_price_minor >= 0),
  provider_renewal_cost_minor BIGINT NOT NULL DEFAULT 0 CHECK (provider_renewal_cost_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (length(currency) = 3),
  auto_renew BOOLEAN NOT NULL DEFAULT false,
  customer_auto_charge_authorized BOOLEAN NOT NULL DEFAULT false,
  auto_charge_authorized_at TIMESTAMPTZ,
  promotional_or_included BOOLEAN NOT NULL DEFAULT false,
  promotional_contract_ref TEXT,
  renewal_status TEXT NOT NULL DEFAULT 'pending_registration_payment' CHECK (renewal_status IN (
    'pending_registration_payment',
    'paid_pending_registrar_registration',
    'active',
    'renewal_due',
    'renewal_invoiced',
    'renewal_payment_failed',
    'paid_pending_registrar_renewal',
    'renewed',
    'grace_period',
    'redemption_period',
    'expired',
    'cancelled'
  )),
  registration_obligation_id UUID,
  registration_invoice_id UUID,
  current_renewal_obligation_id UUID,
  current_renewal_invoice_id UUID,
  last_successful_payment_id UUID,
  last_registrar_confirmation_ref TEXT,
  next_renewal_date DATE,
  grace_expires_at DATE,
  redemption_deadline_at DATE,
  renewal_retry_count INTEGER NOT NULL DEFAULT 0 CHECK (renewal_retry_count >= 0),
  escalated_to_ops BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (domain_name)
);

CREATE INDEX IF NOT EXISTS domain_billing_registry_tenant_expiry_idx
  ON billing.domain_billing_registry (tenant_id, renewal_status, next_renewal_date);

-- Prevent duplicate renewal invoices for the same domain and renewal cycle
CREATE TABLE IF NOT EXISTS billing.domain_renewal_cycles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  domain_registry_id UUID NOT NULL REFERENCES billing.domain_billing_registry(id) ON DELETE RESTRICT,
  domain_name TEXT NOT NULL,
  renewal_period_key TEXT NOT NULL,
  obligation_id UUID,
  invoice_id UUID,
  payment_settled BOOLEAN NOT NULL DEFAULT false,
  registrar_confirmed BOOLEAN NOT NULL DEFAULT false,
  registrar_confirmation_ref TEXT,
  registrar_error TEXT,
  status TEXT NOT NULL DEFAULT 'invoiced' CHECK (status IN (
    'invoiced', 'payment_failed', 'paid_pending_registrar', 'completed_renewed', 'registrar_failed_escalated', 'cancelled'
  )),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, domain_registry_id, renewal_period_key),
  -- Never allow completed_renewed unless BOTH payment_settled AND registrar_confirmed are true
  CHECK (status <> 'completed_renewed' OR (payment_settled = true AND registrar_confirmed = true))
);

-- ---------------------------------------------------------------------------
-- 4. Vehicle Tracking & School Bus Tracking Subscriptions (Phase 5)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.vehicle_tracking_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  vehicle_id TEXT NOT NULL,
  tracking_device_id TEXT NOT NULL,
  service_model TEXT NOT NULL CHECK (service_model IN (
    'per_vehicle_monthly',
    'per_device_monthly',
    'sim_connectivity',
    'usage_based_contract',
    'school_bus_tracking'
  )),
  provider TEXT NOT NULL DEFAULT 'traccar',
  provider_account_ref TEXT,
  service_start_date DATE NOT NULL,
  subscription_status TEXT NOT NULL DEFAULT 'pending_payment' CHECK (subscription_status IN (
    'pending_payment', 'active', 'grace_period', 'suspended', 'cancelled'
  )),
  provider_service_status TEXT NOT NULL DEFAULT 'inactive' CHECK (provider_service_status IN (
    'inactive', 'active', 'suspended_non_payment', 'deactivated'
  )),
  billing_frequency TEXT NOT NULL DEFAULT 'monthly' CHECK (billing_frequency IN ('monthly', 'termly', 'annual')),
  unit_tariff_minor BIGINT NOT NULL CHECK (unit_tariff_minor >= 0),
  provider_cost_minor BIGINT NOT NULL DEFAULT 0 CHECK (provider_cost_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (length(currency) = 3),
  grace_period_days INTEGER NOT NULL DEFAULT 10 CHECK (grace_period_days >= 1),
  next_renewal_date DATE NOT NULL,
  grace_expires_at DATE,
  latest_payment_obligation_id UUID,
  vehicle_config_preserved BOOLEAN NOT NULL DEFAULT true,
  historical_gps_data_preserved BOOLEAN NOT NULL DEFAULT true,
  suspended_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  restored_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, vehicle_id, tracking_device_id, service_model)
);

CREATE TABLE IF NOT EXISTS billing.vehicle_tracking_billing_periods (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  tracking_subscription_id UUID NOT NULL REFERENCES billing.vehicle_tracking_subscriptions(id) ON DELETE RESTRICT,
  billing_period_key TEXT NOT NULL,
  consumption_event_id UUID,
  obligation_id UUID,
  invoice_id UUID,
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (length(currency) = 3),
  status TEXT NOT NULL DEFAULT 'billed' CHECK (status IN ('billed', 'invoiced', 'paid', 'overdue', 'void')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, tracking_subscription_id, billing_period_key)
);

-- ---------------------------------------------------------------------------
-- 5. Consolidated PAYG Invoice Columns (Phase 6)
-- ---------------------------------------------------------------------------
ALTER TABLE billing.invoices
  ADD COLUMN IF NOT EXISTS consolidated_payg BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS payg_billing_period TEXT,
  ADD COLUMN IF NOT EXISTS currency_separation_verified BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS exchange_rate_source TEXT,
  ADD COLUMN IF NOT EXISTS includes_acquisition_installments BOOLEAN NOT NULL DEFAULT false;

-- Prevent duplicate consolidated PAYG invoices per tenant + period + currency
CREATE UNIQUE INDEX IF NOT EXISTS invoices_consolidated_payg_dedupe_idx
  ON billing.invoices (tenant_id, payg_billing_period, currency)
  WHERE consolidated_payg = true AND status <> 'void';

-- ---------------------------------------------------------------------------
-- 6. Idempotent Scheduled Jobs & Outbox Events (Phase 8)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.payg_scheduled_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_type TEXT NOT NULL CHECK (job_type IN (
    'communication_usage_ingestion',
    'provider_statement_reconciliation',
    'daily_consumption_aggregation',
    'monthly_consolidated_invoicing',
    'domain_renewal_preparation',
    'domain_renewal_invoicing',
    'vehicle_tracking_renewal_billing',
    'payment_retries',
    'overdue_notifications',
    'billing_reconciliation',
    'failed_job_recovery'
  )),
  job_key TEXT NOT NULL UNIQUE,
  as_of_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed', 'recovered')),
  attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  items_processed INTEGER NOT NULL DEFAULT 0 CHECK (items_processed >= 0),
  charges_generated INTEGER NOT NULL DEFAULT 0 CHECK (charges_generated >= 0),
  failure_reason TEXT,
  result_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS billing.payg_outbox_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dispatched', 'failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  dispatched_at TIMESTAMPTZ
);

-- ---------------------------------------------------------------------------
-- 7. Enforce FORCED Row-Level Security on All New Tenant-Scoped Tables (Phase 11)
-- ---------------------------------------------------------------------------
DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'billing.domain_billing_registry',
    'billing.domain_renewal_cycles',
    'billing.vehicle_tracking_subscriptions',
    'billing.vehicle_tracking_billing_periods',
    'billing.payg_outbox_events'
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
