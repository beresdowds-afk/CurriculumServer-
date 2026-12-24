-- Migration 072: Cost Attribution Basis Separation (provider_actual vs rate_card vs estimate)
-- & Canonical F0-F15 Feature / Central Service Entitlement Constraint Alignment.

-- ---------------------------------------------------------------------------
-- 1. Cloud Billing Margin Snapshots: Explicit Cost Basis & Separation
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('cloud_billing.margin_snapshots') IS NOT NULL THEN
    ALTER TABLE cloud_billing.margin_snapshots
      ADD COLUMN IF NOT EXISTS cost_basis TEXT NOT NULL DEFAULT 'estimate'
        CHECK (cost_basis IN ('provider_actual', 'rate_card', 'estimate')),
      ADD COLUMN IF NOT EXISTS provider_actual_cost_minor BIGINT,
      ADD COLUMN IF NOT EXISTS rate_card_cost_minor BIGINT,
      ADD COLUMN IF NOT EXISTS estimated_cost_minor BIGINT,
      ADD COLUMN IF NOT EXISTS service_category TEXT NOT NULL DEFAULT 'all';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Expand production.instance_feature_states CHECK constraint to Canonical F0-F15 + F15 Children
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c_name TEXT;
BEGIN
  IF to_regclass('production.instance_feature_states') IS NOT NULL THEN
    FOR c_name IN
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'production.instance_feature_states'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) LIKE '%feature_id%'
    LOOP
      EXECUTE format('ALTER TABLE production.instance_feature_states DROP CONSTRAINT IF EXISTS %I', c_name);
    END LOOP;

    ALTER TABLE production.instance_feature_states
      ADD CONSTRAINT instance_feature_states_feature_id_check
      CHECK (feature_id IN (
        -- Legacy reusable feature IDs (preserved for backward compatibility)
        'adaptive_remedial_engine',
        'ai_curriculum_advisor',
        'secure_cbt_lockdown',
        'bursary_psp_multi_split',
        'parent_ward_security_hub',
        -- Canonical F0-F15 feature IDs
        'school_identity_authentication',
        'school_administration',
        'student_guardian_management',
        'cf_hr',
        'attendance_punctuality',
        'curriculum_intelligence',
        'lesson_planning_delivery',
        'question_bank_assessment',
        'secure_cbt',
        'adaptive_learning_remedial',
        'academic_records_reporting',
        'school_finance',
        'communications_notifications',
        'analytics_governance',
        'gate_security_pickup',
        'campus_logistics',
        -- Independent F15 child capabilities & commercial add-ons
        'digital_library',
        'boarding_hostel',
        'school_transport',
        'central_vehicle_tracking_integration',
        'custom_domain_whitelabel'
      ));
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Expand production.application_service_entitlements CHECK constraint to all Central Services
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c_name TEXT;
BEGIN
  IF to_regclass('production.application_service_entitlements') IS NOT NULL THEN
    FOR c_name IN
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'production.application_service_entitlements'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) LIKE '%service_id%'
    LOOP
      EXECUTE format('ALTER TABLE production.application_service_entitlements DROP CONSTRAINT IF EXISTS %I', c_name);
    END LOOP;

    ALTER TABLE production.application_service_entitlements
      ADD CONSTRAINT application_service_entitlements_service_id_check
      CHECK (service_id IN (
        'central_curriculum',
        'central_textbooks',
        'central_vehicle_tracking',
        'central_messaging',
        'central_ai_gateway',
        'central_identity_auth',
        'central_domains_dns',
        'central_payment_connectivity',
        'central_billing_metering',
        'central_observability_governance'
      ));
  END IF;
END $$;
