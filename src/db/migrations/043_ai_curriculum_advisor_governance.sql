-- Migration 043: AI Curriculum Advisor School Configuration & Platform AI Administration
-- Extends Central AI Gateway (017/019) with school-level curriculum/tutor policies
-- and platform-level provider routing, fallback, and cost controls.

CREATE TABLE IF NOT EXISTS production.school_ai_configurations (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  school_id UUID NOT NULL,
  curriculum_standard TEXT NOT NULL DEFAULT 'NERDC'
    CHECK (curriculum_standard IN ('NERDC', 'WAEC', 'NECO', 'CAMBRIDGE', 'CUSTOM')),
  default_model_tier TEXT NOT NULL DEFAULT 'standard'
    CHECK (default_model_tier IN ('fast', 'standard', 'reasoning')),
  monthly_token_budget INTEGER NOT NULL DEFAULT 1000000 CHECK (monthly_token_budget >= 10000),
  soft_cap_percent NUMERIC(5,2) NOT NULL DEFAULT 85.00 CHECK (soft_cap_percent BETWEEN 50 AND 99),
  require_teacher_review_for_lesson_drafts BOOLEAN NOT NULL DEFAULT true,
  enable_student_policy_tutor BOOLEAN NOT NULL DEFAULT true,
  require_parent_consent_for_minor_tutoring BOOLEAN NOT NULL DEFAULT true,
  allowed_capabilities TEXT[] NOT NULL DEFAULT ARRAY[
    'LESSON_GENERATION', 'CURRICULUM_CONTENT_GENERATION', 'ASSESSMENT_SUPPORT'
  ]::TEXT[],
  updated_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, application_instance_id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS control_plane.ai_platform_provider_configs (
  provider_id TEXT PRIMARY KEY CHECK (provider_id IN ('GOOGLE_GEMINI')),
  display_name TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  default_fast_model TEXT NOT NULL DEFAULT 'gemini-3.1-flash-lite',
  default_standard_model TEXT NOT NULL DEFAULT 'gemini-4-hydrogen',
  default_reasoning_model TEXT NOT NULL DEFAULT 'gemini-4-hydrogen',
  fallback_model TEXT NOT NULL DEFAULT 'gemini-3.1-flash-lite',
  fallback_enabled BOOLEAN NOT NULL DEFAULT true,
  global_rate_limit_rpm INTEGER NOT NULL DEFAULT 600 CHECK (global_rate_limit_rpm >= 10),
  estimated_cost_per_1k_input_usd NUMERIC(10,6) NOT NULL DEFAULT 0.000100,
  estimated_cost_per_1k_output_usd NUMERIC(10,6) NOT NULL DEFAULT 0.000400,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO control_plane.ai_platform_provider_configs (
  provider_id, display_name, enabled,
  default_fast_model, default_standard_model, default_reasoning_model, fallback_model
) VALUES (
  'GOOGLE_GEMINI', 'Google Gemini (Central AI Gateway)', true,
  'gemini-3.1-flash-lite', 'gemini-4-hydrogen', 'gemini-4-hydrogen', 'gemini-3.1-flash-lite'
) ON CONFLICT (provider_id) DO NOTHING;

ALTER TABLE production.school_ai_configurations ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.school_ai_configurations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON production.school_ai_configurations;
CREATE POLICY tenant_isolation ON production.school_ai_configurations
  USING (tenant_id::text = production.current_tenant_id() OR production.is_verified_control_plane_context())
  WITH CHECK (tenant_id::text = production.current_tenant_id() OR production.is_verified_control_plane_context());

ALTER TABLE control_plane.ai_platform_provider_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.ai_platform_provider_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS control_plane_admin_only ON control_plane.ai_platform_provider_configs;
CREATE POLICY control_plane_admin_only ON control_plane.ai_platform_provider_configs
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

INSERT INTO production.permissions (code, description) VALUES
  ('ai.school_config.manage', 'Configure school AI Curriculum Advisor standards, budgets, and tutor policy'),
  ('ai.platform.manage', 'Manage platform AI provider configuration, routing, fallback, and global quotas')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  ('tenant_admin', 'ai.school_config.manage'),
  ('proprietor', 'ai.school_config.manage'),
  ('principal', 'ai.school_config.manage'),
  ('principal_administrator', 'ai.school_config.manage'),
  ('ict_system_administrator', 'ai.school_config.manage'),
  ('academic_coordinator', 'ai.curriculum.generate'),
  ('teacher', 'ai.curriculum.generate'),
  ('subject_teacher', 'ai.curriculum.generate'),
  ('student', 'ai.tutor.use')
ON CONFLICT (role_code, permission_code) DO NOTHING;
