-- =============================================================================
-- Migration 112: Central AI Gateway RLS Verification & Application Hardening
-- Forward-only, idempotent, PostgreSQL 17 & Supabase compatible.
--
-- Remediates:
--   1. Upgrades Forced RLS policies on production.ai_gateway_requests,
--      production.ai_gateway_usage_metrics, and production.ai_gateway_audit_events
--      to uniformly enforce production.verified_authorization_context_kind() = 'tenant'
--      matching Migration 098 hardening on all other AI tenant tables.
--   2. Expands calling_application / application_id CHECK constraints to include
--      'TEACHERS_SUITE' (F16 Lecture Notes & F17 Teaching Guide) and seeds
--      ASSIGNMENT_GENERATION, LECTURE_NOTES_GENERATION, TEACHING_GUIDE_GENERATION
--      into production.ai_gateway_capabilities.
--   3. Enforces least-privilege REVOKE ALL FROM PUBLIC on all AI tables.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Upgrade Forced RLS Policies on 017 AI Execution, Usage & Audit Ledgers
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_tbl TEXT;
  v_policy_name TEXT;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY[
    'production.ai_gateway_requests',
    'production.ai_gateway_usage_metrics',
    'production.ai_gateway_audit_events'
  ] LOOP
    v_policy_name := replace(v_tbl, 'production.', '') || '_tenant_isolation';
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', v_tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', v_tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %s', v_policy_name, v_tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %s
       FOR ALL
       USING (
         production.is_verified_control_plane_context()
         OR (
           production.verified_authorization_context_kind() = ''tenant''
           AND tenant_id IS NOT NULL
           AND tenant_id::text = production.current_tenant_id()::text
         )
       )
       WITH CHECK (
         production.is_verified_control_plane_context()
         OR (
           production.verified_authorization_context_kind() = ''tenant''
           AND tenant_id IS NOT NULL
           AND tenant_id::text = production.current_tenant_id()::text
         )
       )',
      v_policy_name,
      v_tbl
    );
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 2. Align Application CHECK Constraints with Registered Applications (incl. TEACHERS_SUITE)
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  SELECT c.conname INTO v_conname
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'production'
    AND t.relname = 'ai_gateway_requests'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%calling_application%';
  IF v_conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE production.ai_gateway_requests DROP CONSTRAINT %I', v_conname);
  END IF;
  ALTER TABLE production.ai_gateway_requests
    ADD CONSTRAINT ai_gateway_requests_calling_application_chk
    CHECK (calling_application IN (
      'CURRICULUM_SERVER', 'CURRICULUM_FLOW', 'SCHOOL_INSTANCE', 'PROVISIONING_AGENT', 'TEACHERS_SUITE'
    ));

  v_conname := NULL;
  SELECT c.conname INTO v_conname
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'production'
    AND t.relname = 'ai_gateway_capabilities'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%application_id%';
  IF v_conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE production.ai_gateway_capabilities DROP CONSTRAINT %I', v_conname);
  END IF;
  ALTER TABLE production.ai_gateway_capabilities
    ADD CONSTRAINT ai_gateway_capabilities_application_id_chk
    CHECK (application_id IN (
      'CURRICULUM_SERVER', 'CURRICULUM_FLOW', 'SCHOOL_INSTANCE', 'PROVISIONING_AGENT', 'TEACHERS_SUITE'
    ));

  v_conname := NULL;
  SELECT c.conname INTO v_conname
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'production'
    AND t.relname = 'tenant_ai_entitlements'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%application_id%';
  IF v_conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE production.tenant_ai_entitlements DROP CONSTRAINT %I', v_conname);
  END IF;
  ALTER TABLE production.tenant_ai_entitlements
    ADD CONSTRAINT tenant_ai_entitlements_application_id_chk
    CHECK (application_id IN (
      'CURRICULUM_FLOW', 'SCHOOL_INSTANCE', 'TEACHERS_SUITE'
    ));
END $$;

-- Seed missing registered capabilities idempotently
INSERT INTO production.ai_gateway_capabilities (
  capability_id, application_id, description, default_model_tier, default_model_id,
  requires_tenant_context, requires_teacher_review, read_only_advisory, required_permissions
) VALUES
  ('ASSIGNMENT_GENERATION', 'CURRICULUM_FLOW', 'F19 curriculum-aware school assignment and homework generation (retrospective, prospective, remediation)', 'standard', 'gemini-4-hydrogen', true, true, false, '["ai.assessments.generate"]'::jsonb),
  ('LECTURE_NOTES_GENERATION', 'TEACHERS_SUITE', 'F16 comprehensive curriculum-grounded teacher lecture notes for entitled Teacher Suite owners', 'standard', 'gemini-4-hydrogen', false, true, false, '["ai.curriculum.generate"]'::jsonb),
  ('TEACHING_GUIDE_GENERATION', 'TEACHERS_SUITE', 'F17 classroom-ready teaching delivery guidance synthesized from approved lesson notes and F16 lecture notes', 'standard', 'gemini-4-hydrogen', false, true, false, '["ai.curriculum.generate"]'::jsonb)
ON CONFLICT (capability_id) DO NOTHING;

-- -----------------------------------------------------------------------------
-- 3. Least-Privilege Database Access Hardening (REVOKE ALL FROM PUBLIC)
-- -----------------------------------------------------------------------------
REVOKE ALL ON TABLE production.ai_gateway_capabilities FROM PUBLIC;
REVOKE ALL ON TABLE production.tenant_ai_entitlements FROM PUBLIC;
REVOKE ALL ON TABLE production.ai_gateway_requests FROM PUBLIC;
REVOKE ALL ON TABLE production.ai_gateway_usage_metrics FROM PUBLIC;
REVOKE ALL ON TABLE production.ai_gateway_audit_events FROM PUBLIC;
REVOKE ALL ON TABLE production.school_ai_configurations FROM PUBLIC;
REVOKE ALL ON TABLE production.school_ai_activation_events FROM PUBLIC;
REVOKE ALL ON TABLE production.ai_quota_reservations FROM PUBLIC;
REVOKE ALL ON TABLE control_plane.ai_platform_provider_configs FROM PUBLIC;
REVOKE ALL ON TABLE control_plane.ai_platform_admin_audit_logs FROM PUBLIC;
