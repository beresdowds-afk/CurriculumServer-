-- Migration 071: Unified Commercial Usage Engine, Continuous Services Catalogue,
-- Prepaid Service Wallets & PR 3 CMAG Schema Alignment (cmag_usage_events + cmag_usage_daily).
-- Strictly additive: preserves production.cmag_usage_records without deleting historical data.

CREATE OR REPLACE FUNCTION billing.reject_usage_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'billing.% is append-only immutable financial usage evidence', TG_TABLE_NAME;
END;
$$;

-- ---------------------------------------------------------------------------
-- 1. PR 3: CMAG Event-Level Evidence & Daily Aggregate Alignment
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.cmag_usage_events (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_id TEXT NOT NULL DEFAULT 'app_curriculum_flow',
  outbox_id UUID,
  attempt_id UUID,
  idempotency_key TEXT NOT NULL,
  usage_date DATE NOT NULL DEFAULT CURRENT_DATE,
  channel TEXT NOT NULL CHECK (channel IN ('sms', 'whatsapp', 'email', 'web_push')),
  classification TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('provider_accepted', 'delivered', 'failed', 'rejected')),
  billable BOOLEAN NOT NULL DEFAULT true,
  provider_cost_minor BIGINT NOT NULL DEFAULT 0 CHECK (provider_cost_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  commercial_usage_event_id UUID,
  wallet_transaction_id UUID,
  reconciled_at TIMESTAMPTZ,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS cmag_usage_events_tenant_date_idx
  ON production.cmag_usage_events (tenant_id, usage_date DESC, channel);

CREATE TABLE IF NOT EXISTS production.cmag_usage_daily (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_id TEXT NOT NULL DEFAULT 'app_curriculum_flow',
  usage_date DATE NOT NULL DEFAULT CURRENT_DATE,
  channel TEXT NOT NULL CHECK (channel IN ('sms', 'whatsapp', 'email', 'web_push')),
  classification TEXT NOT NULL,
  provider_id TEXT NOT NULL DEFAULT 'unknown',
  sent_count INTEGER NOT NULL DEFAULT 0 CHECK (sent_count >= 0),
  delivered_count INTEGER NOT NULL DEFAULT 0 CHECK (delivered_count >= 0),
  failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  cost_minor BIGINT NOT NULL DEFAULT 0 CHECK (cost_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, application_id, usage_date, channel, classification, provider_id)
);

CREATE TABLE IF NOT EXISTS control_plane.cmag_usage_daily (
  usage_date DATE NOT NULL DEFAULT CURRENT_DATE,
  channel TEXT NOT NULL CHECK (channel IN ('sms', 'whatsapp', 'email', 'web_push')),
  classification TEXT NOT NULL,
  provider_id TEXT NOT NULL DEFAULT 'unknown',
  sent_count INTEGER NOT NULL DEFAULT 0 CHECK (sent_count >= 0),
  delivered_count INTEGER NOT NULL DEFAULT 0 CHECK (delivered_count >= 0),
  failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  cost_minor BIGINT NOT NULL DEFAULT 0 CHECK (cost_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (usage_date, channel, classification, provider_id)
);

-- Non-destructive backfill from legacy production.cmag_usage_records into production.cmag_usage_daily
INSERT INTO production.cmag_usage_daily (
  tenant_id, application_id, usage_date, channel, classification, provider_id,
  sent_count, delivered_count, failed_count, cost_minor, currency, updated_at
)
SELECT
  tenant_id, application_id, usage_date, channel, classification, 'legacy_backfill',
  sent_count, delivered_count, failed_count, cost_minor, currency, updated_at
FROM production.cmag_usage_records
ON CONFLICT (tenant_id, application_id, usage_date, channel, classification, provider_id) DO NOTHING;

DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'production.cmag_usage_events',
    'production.cmag_usage_daily'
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

-- ---------------------------------------------------------------------------
-- 2. Active Continuously Billable Services per School
--    (Applies equally to One-Time Purchase, Lease-to-Own & Subscription schools)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.continuous_service_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  service_id TEXT NOT NULL,
  service_category TEXT NOT NULL CHECK (service_category IN (
    'communication_service', 'domain_service', 'vehicle_tracking',
    'infrastructure_hosting', 'ai_service', 'external_operational'
  )),
  billing_model TEXT NOT NULL CHECK (billing_model IN ('fixed_recurring', 'metered', 'hybrid', 'prepaid_wallet', 'annual_renewal')),
  billing_unit TEXT NOT NULL,
  rate_minor BIGINT NOT NULL CHECK (rate_minor >= 0),
  included_allowance BIGINT NOT NULL DEFAULT 0 CHECK (included_allowance >= 0),
  active_quantity INTEGER NOT NULL DEFAULT 1 CHECK (active_quantity >= 0),
  overage_policy TEXT NOT NULL DEFAULT 'metered_postpaid',
  provider_id TEXT,
  billing_frequency TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  renewal_date DATE,
  expiry_date DATE,
  price_book_version_id UUID REFERENCES billing.price_book_versions(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending_renewal', 'grace_period', 'suspended', 'cancelled')),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, service_id)
);

-- ---------------------------------------------------------------------------
-- 3. Unified Commercial Usage Events (Append-Only, Idempotent)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.commercial_usage_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  suite_or_feature_id TEXT,
  service_id TEXT NOT NULL,
  service_category TEXT NOT NULL CHECK (service_category IN (
    'communication_service', 'domain_service', 'vehicle_tracking',
    'infrastructure_hosting', 'ai_service', 'external_operational', 'metered_consumption'
  )),
  meter_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  quantity NUMERIC(18, 4) NOT NULL CHECK (quantity > 0),
  unit TEXT NOT NULL,
  provider_cost_minor BIGINT NOT NULL DEFAULT 0 CHECK (provider_cost_minor >= 0),
  customer_rate_minor BIGINT NOT NULL DEFAULT 0 CHECK (customer_rate_minor >= 0),
  allowance_consumed NUMERIC(18, 4) NOT NULL DEFAULT 0 CHECK (allowance_consumed >= 0),
  billable_quantity NUMERIC(18, 4) NOT NULL DEFAULT 0 CHECK (billable_quantity >= 0),
  billable_amount_minor BIGINT NOT NULL DEFAULT 0 CHECK (billable_amount_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  idempotency_key TEXT NOT NULL,
  source_system TEXT NOT NULL CHECK (source_system IN (
    'ai_gateway', 'cmag_messaging', 'cbt_engine', 'vehicle_tracking', 'domain_registry', 'infrastructure_meter', 'external_api', 'manual_adjustment'
  )),
  source_reference TEXT NOT NULL,
  processing_status TEXT NOT NULL CHECK (processing_status IN ('completed_billable', 'failed_non_billable', 'rejected_non_billable', 'refunded')),
  settlement_mode TEXT NOT NULL DEFAULT 'postpaid_statement' CHECK (settlement_mode IN ('postpaid_statement', 'prepaid_wallet', 'included_allowance', 'non_billable')),
  reconciliation_status TEXT NOT NULL DEFAULT 'unreconciled' CHECK (reconciliation_status IN ('unreconciled', 'wallet_debited', 'invoiced', 'reconciled', 'refunded', 'excluded_failed')),
  usage_statement_id UUID,
  wallet_transaction_id UUID,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS billing_commercial_usage_tenant_date_idx
  ON billing.commercial_usage_events (tenant_id, occurred_at DESC, service_id);

-- ---------------------------------------------------------------------------
-- 4. Prepaid Service Wallets (Strictly Separate from Acquisition & Subscription Balances)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.prepaid_wallets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  wallet_scope TEXT NOT NULL DEFAULT 'operational_services'
    CHECK (wallet_scope IN ('operational_services', 'messaging', 'ai_consumption', 'vehicle_tracking')),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  balance_minor BIGINT NOT NULL DEFAULT 0 CHECK (balance_minor >= 0),
  low_balance_threshold_minor BIGINT NOT NULL DEFAULT 500000 CHECK (low_balance_threshold_minor >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, wallet_scope, currency)
);

CREATE TABLE IF NOT EXISTS billing.prepaid_wallet_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  wallet_id UUID NOT NULL REFERENCES billing.prepaid_wallets(id) ON DELETE RESTRICT,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN ('topup', 'usage_debit', 'refund_credit', 'adjustment')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  balance_after_minor BIGINT NOT NULL CHECK (balance_after_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  idempotency_key TEXT NOT NULL,
  reference_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);

DROP TRIGGER IF EXISTS prepaid_wallet_transactions_immutable ON billing.prepaid_wallet_transactions;
CREATE TRIGGER prepaid_wallet_transactions_immutable
  BEFORE UPDATE OR DELETE ON billing.prepaid_wallet_transactions
  FOR EACH ROW EXECUTE FUNCTION billing.reject_usage_ledger_mutation();

-- ---------------------------------------------------------------------------
-- 5. Postpaid Usage Statements (Separate from Recurring Subscriptions)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS billing.usage_statements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  statement_number TEXT NOT NULL UNIQUE,
  billing_period_start DATE NOT NULL,
  billing_period_end DATE NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency ~ '^[A-Z]{3}$'),
  total_events_count INTEGER NOT NULL DEFAULT 0 CHECK (total_events_count >= 0),
  total_provider_cost_minor BIGINT NOT NULL DEFAULT 0 CHECK (total_provider_cost_minor >= 0),
  total_billable_minor BIGINT NOT NULL DEFAULT 0 CHECK (total_billable_minor >= 0),
  invoice_id UUID REFERENCES billing.invoices(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'finalized', 'invoiced', 'paid')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, billing_period_start, billing_period_end)
);

DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'billing.continuous_service_subscriptions',
    'billing.commercial_usage_events',
    'billing.prepaid_wallets',
    'billing.prepaid_wallet_transactions',
    'billing.usage_statements'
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
