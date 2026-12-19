-- =============================================================================
-- Migration 088: School Intelligence Layer (SIL) — Mandatory School AI Capability
-- Forward-only, idempotent SQL migration extending School Provisioning (006/007),
-- SIRAT (052), Central AI Gateway (017/043), and CFIPRE (057).
--
-- Leaves migrations 001–087 strictly immutable.
-- Compatible with Supabase PostgreSQL 17 and Cloud SQL PostgreSQL 17
-- (no nested BEGIN;, no ALTER SYSTEM, no superuser DDL).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Authoritative Per-School SIL Configuration
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.school_sil_configurations (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  sil_service_identity TEXT NOT NULL
    CHECK (length(trim(sil_service_identity)) BETWEEN 8 AND 180),
  enabled BOOLEAN NOT NULL DEFAULT true,
  display_name TEXT NOT NULL
    CHECK (length(trim(display_name)) BETWEEN 3 AND 60),
  default_display_name TEXT NOT NULL
    CHECK (length(trim(default_display_name)) BETWEEN 3 AND 60),
  config_version TEXT NOT NULL DEFAULT '1.0.0'
    CHECK (config_version IN ('1.0.0')),
  ai_gateway_service_id TEXT NOT NULL DEFAULT 'central_ai_gateway'
    CHECK (ai_gateway_service_id = 'central_ai_gateway'),
  model_config_ref JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(model_config_ref) = 'object'),
  knowledge_context JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(knowledge_context) = 'object'),
  role_profiles JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(role_profiles) = 'array'),
  permission_authority TEXT NOT NULL DEFAULT 'school_rbac_production_role_permissions'
    CHECK (permission_authority = 'school_rbac_production_role_permissions'),
  entitlement_config JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(entitlement_config) = 'object'),
  usage_quota JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(usage_quota) = 'object'),
  audit_config JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(audit_config) = 'object'),
  preferences JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(preferences) = 'object'),
  readiness_status TEXT NOT NULL DEFAULT 'PENDING_VERIFICATION'
    CHECK (readiness_status IN (
      'NOT_CONFIGURED',
      'CONFIGURING',
      'PENDING_VERIFICATION',
      'READY',
      'DEGRADED',
      'BLOCKED',
      'FAILED'
    )),
  last_readiness_verified_at TIMESTAMPTZ,
  updated_by TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, application_instance_id),
  UNIQUE (sil_service_identity),
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS production_school_sil_configs_school_idx
  ON production.school_sil_configurations (tenant_id, school_id, application_instance_id);

-- -----------------------------------------------------------------------------
-- 2. CFIPRE SIL Readiness Verification History
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.school_sil_readiness_assessments (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  assessment_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  sil_config_version TEXT,
  status TEXT NOT NULL
    CHECK (status IN (
      'NOT_CONFIGURED',
      'CONFIGURING',
      'PENDING_VERIFICATION',
      'READY',
      'DEGRADED',
      'BLOCKED',
      'FAILED'
    )),
  passed BOOLEAN NOT NULL DEFAULT false,
  accepted_by_policy BOOLEAN NOT NULL DEFAULT false,
  checks JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(checks) = 'array'),
  failed_checks JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(failed_checks) = 'array'),
  warning_checks JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(warning_checks) = 'array'),
  remediation_instructions JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(remediation_instructions) = 'array'),
  correlation_id TEXT NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, assessment_id),
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS production_school_sil_readiness_latest_idx
  ON production.school_sil_readiness_assessments (tenant_id, application_instance_id, verified_at DESC);

-- -----------------------------------------------------------------------------
-- 3. School-Scoped SIL Audit Events (Metadata Only — Never Secrets)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.school_sil_audit_events (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  event_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  event_type TEXT NOT NULL
    CHECK (event_type IN (
      'SIL_CREATED',
      'SIL_CONFIGURED',
      'SIL_DISPLAY_NAME_CHANGED',
      'SIL_ROLE_PROFILES_UPDATED',
      'SIL_PERMISSIONS_UPDATED',
      'SIL_KNOWLEDGE_SOURCES_UPDATED',
      'SIL_ENTITLEMENT_UPDATED',
      'SIL_READINESS_VERIFIED',
      'SIL_ADMIN_SETTINGS_UPDATED',
      'SIL_AI_INTERACTION_METADATA',
      'SIL_ACTION_AUTHORIZED',
      'SIL_SECURITY_EVENT_BLOCKED'
    )),
  actor_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  summary TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object'),
  correlation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, event_id),
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS production_school_sil_audit_tenant_idx
  ON production.school_sil_audit_events (tenant_id, application_instance_id, created_at DESC);

-- -----------------------------------------------------------------------------
-- 4. School-Scoped SIL Usage Metering Ledger
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.school_sil_usage_ledger (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  usage_id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  user_id TEXT NOT NULL,
  user_role TEXT NOT NULL,
  role_profile_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  model_id TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  candidates_tokens INTEGER NOT NULL DEFAULT 0 CHECK (candidates_tokens >= 0),
  total_tokens INTEGER NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  billing_period TEXT NOT NULL CHECK (billing_period ~ '^[0-9]{4}-[0-9]{2}$'),
  correlation_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, usage_id),
  FOREIGN KEY (tenant_id, school_id)
    REFERENCES production.schools (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS production_school_sil_usage_period_idx
  ON production.school_sil_usage_ledger (tenant_id, application_instance_id, billing_period, created_at DESC);

-- -----------------------------------------------------------------------------
-- 5. Enforce Forced Row-Level Security & Immutable Tenant Column Triggers
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'production.school_sil_configurations',
    'production.school_sil_readiness_assessments',
    'production.school_sil_audit_events',
    'production.school_sil_usage_ledger'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_isolation ON %s', replace(tbl, 'production.', ''), tbl);
    EXECUTE format('CREATE POLICY %I_tenant_isolation ON %s
      FOR ALL
      USING (
        production.is_verified_control_plane_context()
        OR tenant_id::text = production.current_tenant_id()::text
      )
      WITH CHECK (
        production.is_verified_control_plane_context()
        OR tenant_id::text = production.current_tenant_id()::text
      )', replace(tbl, 'production.', ''), tbl);
    EXECUTE format('DROP TRIGGER IF EXISTS prevent_tenant_id_change ON %s', tbl);
    EXECUTE format(
      'CREATE TRIGGER prevent_tenant_id_change
       BEFORE UPDATE OF tenant_id ON %s
       FOR EACH ROW EXECUTE FUNCTION production.prevent_tenant_column_change()',
      tbl
    );
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 6. Register Canonical Mandatory SIL Template & RBAC Permissions (Existing Roles)
-- -----------------------------------------------------------------------------
INSERT INTO production.application_templates (
  template_id, template_version, display_name, description, category,
  status, provisionable, capabilities, default_features,
  configuration_schema, default_configuration, upgrade_compatibility
) VALUES (
  'school_intelligence_layer', '1.0.0',
  'School Intelligence Layer (SIL)',
  'Mandatory school-branded, role-aware AI intelligence capability powered by the centrally managed Gemini/Vertex AI gateway with strict tenant isolation and CFIPRE readiness verification.',
  'intelligence_foundation', 'active', true,
  '["school_branded_ai_assistant","role_aware_intelligence_profiles","isolated_school_knowledge_context","central_ai_gateway_binding","cfipre_sil_readiness_gate","sil_usage_metering_and_audit"]'::jsonb,
  '["feat_school_administration"]'::jsonb,
  '{"type":"object","properties":{"enabled":{"type":"boolean"},"displayName":{"type":"string"},"configVersion":{"type":"string"},"aiGatewayServiceId":{"type":"string","enum":["central_ai_gateway"]}},"required":["enabled","displayName","configVersion","aiGatewayServiceId"]}'::jsonb,
  '{"enabled":true,"configVersion":"1.0.0","aiGatewayServiceId":"central_ai_gateway","auditEnabled":true}'::jsonb,
  '{"compatibleFrom":[],"mandatoryForSchoolInstances":true,"notes":"Standard mandatory School Intelligence Layer (SIL) foundation"}'::jsonb
)
ON CONFLICT (template_id, template_version) DO NOTHING;

INSERT INTO production.permissions (code, description) VALUES
  ('sil.use', 'Interact with the school School Intelligence Layer (SIL) assistant according to assigned school role'),
  ('sil.config.read', 'Read school SIL configuration, display name, capabilities, and usage quota'),
  ('sil.config.manage', 'Update school-selected SIL display name, permitted capabilities, knowledge sources, and school preferences'),
  ('sil.readiness.read', 'View CFIPRE SIL readiness verification status and remediation guidance'),
  ('sil.audit.read', 'Review school-scoped SIL administrative and AI activity metadata audit records')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code)
SELECT role_code, permission_code
FROM (VALUES
  -- Proprietors, Principals, Tenant Admins & ICT Administrators can manage school SIL settings
  ('tenant_admin', 'sil.use'),
  ('tenant_admin', 'sil.config.read'),
  ('tenant_admin', 'sil.config.manage'),
  ('tenant_admin', 'sil.readiness.read'),
  ('tenant_admin', 'sil.audit.read'),
  ('proprietor', 'sil.use'),
  ('proprietor', 'sil.config.read'),
  ('proprietor', 'sil.config.manage'),
  ('proprietor', 'sil.readiness.read'),
  ('proprietor', 'sil.audit.read'),
  ('principal', 'sil.use'),
  ('principal', 'sil.config.read'),
  ('principal', 'sil.config.manage'),
  ('principal', 'sil.readiness.read'),
  ('principal', 'sil.audit.read'),
  ('principal_administrator', 'sil.use'),
  ('principal_administrator', 'sil.config.read'),
  ('principal_administrator', 'sil.config.manage'),
  ('principal_administrator', 'sil.readiness.read'),
  ('principal_administrator', 'sil.audit.read'),
  ('ict_system_administrator', 'sil.use'),
  ('ict_system_administrator', 'sil.config.read'),
  ('ict_system_administrator', 'sil.config.manage'),
  ('ict_system_administrator', 'sil.readiness.read'),
  ('ict_system_administrator', 'sil.audit.read'),
  -- Vice Principals & Academic Leadership
  ('vice_principal_academic', 'sil.use'),
  ('vice_principal_academic', 'sil.config.read'),
  ('vice_principal_academic', 'sil.readiness.read'),
  ('vice_principal_administration', 'sil.use'),
  ('vice_principal_administration', 'sil.config.read'),
  ('vice_principal_administration', 'sil.readiness.read'),
  ('academic_coordinator', 'sil.use'),
  ('academic_coordinator', 'sil.config.read'),
  ('department_head', 'sil.use'),
  ('department_head', 'sil.config.read'),
  ('dean_student_affairs', 'sil.use'),
  ('dean_student_affairs', 'sil.config.read'),
  -- Teaching, Specialist, Finance, Logistics, Students & Parents
  ('teacher', 'sil.use'),
  ('subject_teacher', 'sil.use'),
  ('examination_officer', 'sil.use'),
  ('examiner', 'sil.use'),
  ('bursar', 'sil.use'),
  ('library_administrator', 'sil.use'),
  ('ict_technician', 'sil.use'),
  ('ict_technician', 'sil.readiness.read'),
  ('transport_manager', 'sil.use'),
  ('housemaster', 'sil.use'),
  ('hostel_assistant', 'sil.use'),
  ('dining_officer', 'sil.use'),
  ('security_officer', 'sil.use'),
  ('administrative_assistant', 'sil.use'),
  ('hr_administrator', 'sil.use'),
  ('hr_officer', 'sil.use'),
  ('staff', 'sil.use'),
  ('student', 'sil.use'),
  ('parent', 'sil.use')
) AS grants(role_code, permission_code)
WHERE EXISTS (SELECT 1 FROM production.roles r WHERE r.code = grants.role_code)
  AND EXISTS (SELECT 1 FROM production.permissions p WHERE p.code = grants.permission_code)
ON CONFLICT (role_code, permission_code) DO NOTHING;
