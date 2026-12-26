-- =============================================================================
-- Migration 098: Central Gemini / Vertex AI Production Readiness Hardening
-- Forward-only, idempotent, PostgreSQL 17 & Supabase compatible.
--
-- Remediates:
--   1. Platform AI administration controls (emergency shutdown, disabled models &
--      capabilities, global daily/monthly caps, immutable admin audit ledger).
--   2. School AI activation lifecycle & commercial subscription allocation caps.
--   3. Concurrency-safe PostgreSQL quota reservation, settlement, and rollback
--      ledger (safe across multiple Cloud Run instances, UTC billing periods,
--      idempotent retry deduplication).
--   4. Usage metering separation of estimated cost vs verified provider billing.
--   5. Forced RLS hardening with verified tenant authorization context checks
--      and immutable tenant_id ownership triggers on all AI tables.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Extend Platform AI Provider Governance Configuration
-- -----------------------------------------------------------------------------
ALTER TABLE control_plane.ai_platform_provider_configs
  ADD COLUMN IF NOT EXISTS emergency_shutdown BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS emergency_shutdown_reason TEXT,
  ADD COLUMN IF NOT EXISTS emergency_shutdown_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS emergency_shutdown_by TEXT,
  ADD COLUMN IF NOT EXISTS disabled_models TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS disabled_capabilities TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS global_daily_request_limit INTEGER NOT NULL DEFAULT 50000,
  ADD COLUMN IF NOT EXISTS global_monthly_token_limit BIGINT NOT NULL DEFAULT 500000000,
  ADD COLUMN IF NOT EXISTS pricing_version TEXT NOT NULL DEFAULT '2026-12-platform-estimate-v1';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ai_platform_provider_global_daily_chk'
  ) THEN
    ALTER TABLE control_plane.ai_platform_provider_configs
      ADD CONSTRAINT ai_platform_provider_global_daily_chk
      CHECK (global_daily_request_limit >= 100);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ai_platform_provider_global_monthly_tokens_chk'
  ) THEN
    ALTER TABLE control_plane.ai_platform_provider_configs
      ADD CONSTRAINT ai_platform_provider_global_monthly_tokens_chk
      CHECK (global_monthly_token_limit >= 100000);
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2. Immutable Platform AI Admin Governance Audit Ledger
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.ai_platform_admin_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'provider_config_updated',
    'model_disabled',
    'model_enabled',
    'capability_disabled',
    'capability_enabled',
    'emergency_shutdown_activated',
    'emergency_shutdown_cleared',
    'school_ai_activated',
    'school_ai_suspended',
    'school_ai_restored',
    'school_ai_revoked',
    'school_commercial_cap_updated',
    'provider_health_probed'
  )),
  target_scope TEXT NOT NULL,
  target_tenant_id UUID,
  target_application_instance_id UUID,
  reason TEXT,
  before_state JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(before_state) = 'object'),
  after_state JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(after_state) = 'object'),
  correlation_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_platform_admin_audit_logs_created_idx
  ON control_plane.ai_platform_admin_audit_logs (created_at DESC);

CREATE INDEX IF NOT EXISTS ai_platform_admin_audit_logs_tenant_idx
  ON control_plane.ai_platform_admin_audit_logs (target_tenant_id, created_at DESC)
  WHERE target_tenant_id IS NOT NULL;

ALTER TABLE control_plane.ai_platform_admin_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.ai_platform_admin_audit_logs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_platform_admin_audit_logs_control_plane_only
  ON control_plane.ai_platform_admin_audit_logs;
CREATE POLICY ai_platform_admin_audit_logs_control_plane_only
  ON control_plane.ai_platform_admin_audit_logs
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

CREATE OR REPLACE FUNCTION control_plane.reject_ai_admin_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Platform AI administration audit logs are append-only and immutable.'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_reject_ai_admin_audit_mutation
  ON control_plane.ai_platform_admin_audit_logs;
CREATE TRIGGER trg_reject_ai_admin_audit_mutation
  BEFORE UPDATE OR DELETE ON control_plane.ai_platform_admin_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION control_plane.reject_ai_admin_audit_mutation();

-- -----------------------------------------------------------------------------
-- 3. School AI Activation Lifecycle & Commercial Subscription Allocation Caps
-- -----------------------------------------------------------------------------
ALTER TABLE production.tenant_ai_entitlements
  ADD COLUMN IF NOT EXISTS commercial_monthly_token_cap INTEGER,
  ADD COLUMN IF NOT EXISTS commercial_subscription_id UUID,
  ADD COLUMN IF NOT EXISTS commercial_subscription_status TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS activation_status TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS activated_by TEXT,
  ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS suspended_by TEXT,
  ADD COLUMN IF NOT EXISTS suspension_reason TEXT,
  ADD COLUMN IF NOT EXISTS restoration_approved_by TEXT,
  ADD COLUMN IF NOT EXISTS restoration_approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tenant_ai_entitlements_comm_token_cap_chk'
  ) THEN
    ALTER TABLE production.tenant_ai_entitlements
      ADD CONSTRAINT tenant_ai_entitlements_comm_token_cap_chk
      CHECK (commercial_monthly_token_cap IS NULL OR commercial_monthly_token_cap >= 10000);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tenant_ai_entitlements_comm_sub_status_chk'
  ) THEN
    ALTER TABLE production.tenant_ai_entitlements
      ADD CONSTRAINT tenant_ai_entitlements_comm_sub_status_chk
      CHECK (commercial_subscription_status IN (
        'active', 'grace_period', 'suspended', 'expired', 'cancelled', 'revoked', 'pending'
      ));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tenant_ai_entitlements_activation_status_chk'
  ) THEN
    ALTER TABLE production.tenant_ai_entitlements
      ADD CONSTRAINT tenant_ai_entitlements_activation_status_chk
      CHECK (activation_status IN ('pending', 'active', 'suspended', 'revoked', 'failed'));
  END IF;
END $$;

ALTER TABLE production.school_ai_configurations
  ADD COLUMN IF NOT EXISTS authorized_commercial_token_cap INTEGER,
  ADD COLUMN IF NOT EXISTS activation_state TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS activation_correlation_id TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'school_ai_config_comm_token_cap_chk'
  ) THEN
    ALTER TABLE production.school_ai_configurations
      ADD CONSTRAINT school_ai_config_comm_token_cap_chk
      CHECK (authorized_commercial_token_cap IS NULL OR authorized_commercial_token_cap >= 10000);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'school_ai_config_activation_state_chk'
  ) THEN
    ALTER TABLE production.school_ai_configurations
      ADD CONSTRAINT school_ai_config_activation_state_chk
      CHECK (activation_state IN ('pending', 'active', 'suspended', 'revoked'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS production.school_ai_activation_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  school_id UUID,
  action TEXT NOT NULL CHECK (action IN (
    'activate', 'reconcile', 'suspend', 'restore', 'revoke', 'activation_failed'
  )),
  previous_status TEXT,
  new_status TEXT NOT NULL,
  subscription_id UUID,
  subscription_status TEXT,
  authorized_monthly_token_cap INTEGER,
  actor_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  reason TEXT,
  idempotency_key TEXT,
  correlation_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS school_ai_activation_events_tenant_idx
  ON production.school_ai_activation_events (tenant_id, application_instance_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS school_ai_activation_events_idempotency_uq
  ON production.school_ai_activation_events (tenant_id, application_instance_id, action, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 4. Concurrency-Safe PostgreSQL Quota Reservation & Settlement Ledger
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.ai_quota_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  entitlement_id UUID REFERENCES production.tenant_ai_entitlements(id) ON DELETE SET NULL,
  request_id UUID REFERENCES production.ai_gateway_requests(id) ON DELETE SET NULL,
  reservation_key TEXT NOT NULL,
  calling_application TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  billing_period_utc TEXT NOT NULL CHECK (billing_period_utc ~ '^[0-9]{4}-[0-9]{2}$'),
  billing_day_utc TEXT NOT NULL CHECK (billing_day_utc ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  reserved_tokens INTEGER NOT NULL CHECK (reserved_tokens >= 0),
  settled_tokens INTEGER CHECK (settled_tokens IS NULL OR settled_tokens >= 0),
  reserved_requests INTEGER NOT NULL DEFAULT 1 CHECK (reserved_requests >= 0),
  settled_requests INTEGER CHECK (settled_requests IS NULL OR settled_requests >= 0),
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'settled', 'released', 'expired')),
  release_reason TEXT,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '15 minutes'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_quota_reservations_key_uq
  ON production.ai_quota_reservations (tenant_id, application_instance_id, reservation_key);

CREATE INDEX IF NOT EXISTS ai_quota_reservations_period_idx
  ON production.ai_quota_reservations (tenant_id, application_instance_id, billing_period_utc, status);

CREATE INDEX IF NOT EXISTS ai_quota_reservations_day_idx
  ON production.ai_quota_reservations (tenant_id, application_instance_id, billing_day_utc, status);

-- Atomic, multi-instance concurrency-safe reservation function using advisory transaction lock
CREATE OR REPLACE FUNCTION production.reserve_ai_quota(
  p_tenant_id UUID,
  p_application_instance_id UUID,
  p_entitlement_id UUID,
  p_reservation_key TEXT,
  p_calling_application TEXT,
  p_capability_id TEXT,
  p_model_id TEXT,
  p_reserved_tokens INTEGER,
  p_effective_monthly_token_cap BIGINT,
  p_effective_daily_request_limit INTEGER,
  p_effective_monthly_request_limit INTEGER
)
RETURNS TABLE (
  reservation_id UUID,
  allowed BOOLEAN,
  denial_reason TEXT,
  used_monthly_tokens BIGINT,
  used_daily_requests INTEGER,
  used_monthly_requests INTEGER
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_now_utc TIMESTAMPTZ := now();
  v_period_utc TEXT := to_char(v_now_utc AT TIME ZONE 'UTC', 'YYYY-MM');
  v_day_utc TEXT := to_char(v_now_utc AT TIME ZONE 'UTC', 'YYYY-MM-DD');
  v_existing RECORD;
  v_used_tokens BIGINT := 0;
  v_used_daily_reqs INTEGER := 0;
  v_used_monthly_reqs INTEGER := 0;
  v_new_id UUID;
BEGIN
  -- Serialize concurrent quota reservations for the same school instance & billing period
  PERFORM pg_advisory_xact_lock(
    hashtext('ai_quota:' || p_tenant_id::text || ':' || p_application_instance_id::text || ':' || v_period_utc)
  );

  -- Expire stale un-settled reservations older than expires_at so crashed workers never leak quota
  UPDATE production.ai_quota_reservations
  SET status = 'expired',
      release_reason = COALESCE(release_reason, 'reservation_ttl_expired'),
      released_at = v_now_utc,
      updated_at = v_now_utc
  WHERE tenant_id = p_tenant_id
    AND application_instance_id = p_application_instance_id
    AND status = 'reserved'
    AND expires_at <= v_now_utc;

  -- Idempotent retry deduplication: return existing reservation for identical key
  SELECT id, status INTO v_existing
  FROM production.ai_quota_reservations
  WHERE tenant_id = p_tenant_id
    AND application_instance_id = p_application_instance_id
    AND reservation_key = p_reservation_key;

  IF FOUND AND v_existing.status IN ('reserved', 'settled') THEN
    SELECT
      COALESCE(SUM(CASE WHEN status = 'settled' THEN COALESCE(settled_tokens, 0) WHEN status = 'reserved' THEN reserved_tokens ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN billing_day_utc = v_day_utc AND status IN ('reserved', 'settled') THEN COALESCE(settled_requests, reserved_requests) ELSE 0 END), 0)::integer,
      COALESCE(SUM(CASE WHEN status IN ('reserved', 'settled') THEN COALESCE(settled_requests, reserved_requests) ELSE 0 END), 0)::integer
    INTO v_used_tokens, v_used_daily_reqs, v_used_monthly_reqs
    FROM production.ai_quota_reservations
    WHERE tenant_id = p_tenant_id
      AND application_instance_id = p_application_instance_id
      AND billing_period_utc = v_period_utc;

    RETURN QUERY SELECT v_existing.id, true, NULL::text, v_used_tokens, v_used_daily_reqs, v_used_monthly_reqs;
    RETURN;
  END IF;

  SELECT
    COALESCE(SUM(CASE WHEN status = 'settled' THEN COALESCE(settled_tokens, 0) WHEN status = 'reserved' THEN reserved_tokens ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN billing_day_utc = v_day_utc AND status IN ('reserved', 'settled') THEN COALESCE(settled_requests, reserved_requests) ELSE 0 END), 0)::integer,
    COALESCE(SUM(CASE WHEN status IN ('reserved', 'settled') THEN COALESCE(settled_requests, reserved_requests) ELSE 0 END), 0)::integer
  INTO v_used_tokens, v_used_daily_reqs, v_used_monthly_reqs
  FROM production.ai_quota_reservations
  WHERE tenant_id = p_tenant_id
    AND application_instance_id = p_application_instance_id
    AND billing_period_utc = v_period_utc;

  IF v_used_daily_reqs >= p_effective_daily_request_limit THEN
    RETURN QUERY SELECT NULL::uuid, false, 'DAILY_REQUEST_QUOTA_EXCEEDED', v_used_tokens, v_used_daily_reqs, v_used_monthly_reqs;
    RETURN;
  END IF;

  IF v_used_monthly_reqs >= p_effective_monthly_request_limit THEN
    RETURN QUERY SELECT NULL::uuid, false, 'MONTHLY_REQUEST_QUOTA_EXCEEDED', v_used_tokens, v_used_daily_reqs, v_used_monthly_reqs;
    RETURN;
  END IF;

  IF (v_used_tokens + GREATEST(0, p_reserved_tokens)) > p_effective_monthly_token_cap THEN
    RETURN QUERY SELECT NULL::uuid, false, 'MONTHLY_TOKEN_BUDGET_EXCEEDED', v_used_tokens, v_used_daily_reqs, v_used_monthly_reqs;
    RETURN;
  END IF;

  INSERT INTO production.ai_quota_reservations (
    tenant_id, application_instance_id, entitlement_id, reservation_key,
    calling_application, capability_id, model_id,
    billing_period_utc, billing_day_utc, reserved_tokens, reserved_requests, status
  ) VALUES (
    p_tenant_id, p_application_instance_id, p_entitlement_id, p_reservation_key,
    p_calling_application, p_capability_id, p_model_id,
    v_period_utc, v_day_utc, GREATEST(0, p_reserved_tokens), 1, 'reserved'
  )
  RETURNING id INTO v_new_id;

  RETURN QUERY SELECT
    v_new_id,
    true,
    NULL::text,
    v_used_tokens + GREATEST(0, p_reserved_tokens),
    v_used_daily_reqs + 1,
    v_used_monthly_reqs + 1;
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Usage Metrics: Separate Estimated Cost vs Verified Provider Billing
-- -----------------------------------------------------------------------------
ALTER TABLE production.ai_gateway_usage_metrics
  ADD COLUMN IF NOT EXISTS billing_period_utc TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'),
  ADD COLUMN IF NOT EXISTS cost_basis TEXT NOT NULL DEFAULT 'unavailable',
  ADD COLUMN IF NOT EXISTS pricing_version TEXT,
  ADD COLUMN IF NOT EXISTS verified_provider_cost_usd NUMERIC(12,6),
  ADD COLUMN IF NOT EXISTS reservation_id UUID REFERENCES production.ai_quota_reservations(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ai_gateway_usage_cost_basis_chk'
  ) THEN
    ALTER TABLE production.ai_gateway_usage_metrics
      ADD CONSTRAINT ai_gateway_usage_cost_basis_chk
      CHECK (cost_basis IN ('unavailable', 'estimated_from_model_pricing', 'verified_provider_billing'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ai_gateway_usage_verified_cost_chk'
  ) THEN
    ALTER TABLE production.ai_gateway_usage_metrics
      ADD CONSTRAINT ai_gateway_usage_verified_cost_chk
      CHECK (verified_provider_cost_usd IS NULL OR verified_provider_cost_usd >= 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS production_ai_gateway_usage_period_idx
  ON production.ai_gateway_usage_metrics (tenant_id, application_instance_id, billing_period_utc);

-- -----------------------------------------------------------------------------
-- 6. Hardened Forced RLS & Immutable tenant_id Ownership Triggers
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION production.reject_ai_tenant_reassignment()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'Tenant ownership of AI Gateway records is immutable.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION production.reject_ai_audit_event_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'AI Gateway audit events are append-only and immutable.'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_reject_ai_audit_event_mutation ON production.ai_gateway_audit_events;
CREATE TRIGGER trg_reject_ai_audit_event_mutation
  BEFORE UPDATE OR DELETE ON production.ai_gateway_audit_events
  FOR EACH ROW
  EXECUTE FUNCTION production.reject_ai_audit_event_mutation();

DO $$
DECLARE
  v_tbl TEXT;
  v_ai_tenant_tables TEXT[] := ARRAY[
    'production.tenant_ai_entitlements',
    'production.school_ai_configurations',
    'production.ai_gateway_requests',
    'production.ai_gateway_usage_metrics',
    'production.ai_gateway_audit_events',
    'production.ai_quota_reservations',
    'production.school_ai_activation_events'
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_ai_tenant_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', v_tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', v_tbl);

    EXECUTE format('DROP TRIGGER IF EXISTS trg_reject_ai_tenant_reassignment ON %s', v_tbl);
    EXECUTE format(
      'CREATE TRIGGER trg_reject_ai_tenant_reassignment
       BEFORE UPDATE ON %s
       FOR EACH ROW
       EXECUTE FUNCTION production.reject_ai_tenant_reassignment()',
      v_tbl
    );
  END LOOP;
END $$;

-- Strengthen RLS on new & existing AI tables to require verified authorization context kind
DROP POLICY IF EXISTS ai_quota_reservations_tenant_isolation ON production.ai_quota_reservations;
CREATE POLICY ai_quota_reservations_tenant_isolation
  ON production.ai_quota_reservations
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()::text
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()::text
    )
  );

DROP POLICY IF EXISTS school_ai_activation_events_tenant_read ON production.school_ai_activation_events;
CREATE POLICY school_ai_activation_events_tenant_read
  ON production.school_ai_activation_events
  FOR SELECT
  USING (
    production.verified_authorization_context_kind() = 'tenant'
    AND tenant_id::text = production.current_tenant_id()::text
  );

DROP POLICY IF EXISTS school_ai_activation_events_control_plane_all ON production.school_ai_activation_events;
CREATE POLICY school_ai_activation_events_control_plane_all
  ON production.school_ai_activation_events
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- Harden existing school_ai_configurations & tenant_ai_entitlements policies to verify context kind
DROP POLICY IF EXISTS tenant_isolation ON production.school_ai_configurations;
CREATE POLICY tenant_isolation ON production.school_ai_configurations
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()::text
    )
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()::text
    )
  );

DROP POLICY IF EXISTS tenant_ai_entitlements_tenant_read ON production.tenant_ai_entitlements;
CREATE POLICY tenant_ai_entitlements_tenant_read ON production.tenant_ai_entitlements
  FOR SELECT
  USING (
    production.verified_authorization_context_kind() = 'tenant'
    AND tenant_id::text = production.current_tenant_id()::text
  );

-- -----------------------------------------------------------------------------
-- 7. Granular Platform AI Governance Permissions
-- -----------------------------------------------------------------------------
INSERT INTO production.permissions (code, description) VALUES
  ('ai.platform.emergency_shutdown', 'Trigger or lift emergency Central AI Gateway shutdown and disable models/capabilities'),
  ('ai.school.activate', 'Activate, reconcile, or restore Central AI Gateway entitlements for provisioned school instances'),
  ('ai.school.suspend', 'Suspend or revoke school-level AI Gateway access and entitlements')
ON CONFLICT (code) DO NOTHING;
