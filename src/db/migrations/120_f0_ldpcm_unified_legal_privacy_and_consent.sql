-- ==============================================================================
-- Migration 120: F0-LDPCM — Unified Legal Documentation, Data Privacy,
--                User Agreements and Consent Management
-- ==============================================================================
-- Domains covered in Central Control-Plane & School-Instance PostgreSQL Topology:
--   1. Domain A (Curriculum Server Platform) — control_plane.f0_legal_*
--      * Platform jurisdiction compliance profiles
--      * Master legal document templates (template status separated from document status)
--      * Platform-wide legal documents (immutable once published)
--      * Append-only platform legal acceptance & consent ledger
--      * Continuous legal maintenance rollout campaigns
--      * Append-only platform legal audit log
--   2. Domain B (Provisioned School Instances) — production.school_legal_*
--      * Strictly tenant-isolated & school-scoped customized legal documents
--      * School legal package provisioning readiness & institutional profile audit
--      * Append-only school legal acceptance, optional consent, withdrawal & guardian ledger
--      * Append-only school legal audit log
--
-- Note on Domain C (Independent Teachers Suite):
--   Personal Teachers Suite legal documents and personal educator consent records
--   are persisted in the isolated Teachers Suite database via:
--     `src/db/teachers-suite-migrations/003_teachers_suite_legal_privacy_and_consent.sql`
--   preserving strict database boundary separation between school/platform records
--   and independent personal educator workspaces.
--
-- Note on SCME Boundary:
--   SCME is NOT used for legal document storage or authentication data.
--
-- Security Invariants:
--   - Forward-only, additive, idempotent, PostgreSQL 17 & Supabase compatible.
--   - REVOKE ALL FROM PUBLIC + ENABLE ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY
--     on every table.
--   - Verified authorization helpers (`production.is_verified_control_plane_context()`,
--     `production.verified_authorization_context_kind() = 'tenant'`,
--     `production.current_tenant_id()`) — zero raw unverified GUC checks.
--   - Append-only immutability triggers blocking UPDATE/DELETE on all acceptance,
--     consent, and audit tables.
--   - Published-document immutability triggers blocking in-place edits of content
--     hash, sections, or version number once a document has been published.
-- ==============================================================================

CREATE SCHEMA IF NOT EXISTS control_plane;
CREATE SCHEMA IF NOT EXISTS production;

-- ------------------------------------------------------------------------------
-- Shared Trigger Functions (Idempotent)
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION control_plane.f0_legal_prevent_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'F0_LEGAL_APPEND_ONLY_VIOLATION: records in %.% are immutable legal evidence and cannot be modified or deleted',
    TG_TABLE_SCHEMA, TG_TABLE_NAME;
END;
$$;

CREATE OR REPLACE FUNCTION control_plane.f0_legal_prevent_published_document_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status IN ('published', 'superseded', 'withdrawn', 'archived') THEN
    IF NEW.content_hash IS DISTINCT FROM OLD.content_hash
       OR NEW.sections_json IS DISTINCT FROM OLD.sections_json
       OR NEW.version_number IS DISTINCT FROM OLD.version_number
       OR NEW.document_type IS DISTINCT FROM OLD.document_type
       OR NEW.domain IS DISTINCT FROM OLD.domain
       OR NEW.template_id IS DISTINCT FROM OLD.template_id
       OR NEW.template_version IS DISTINCT FROM OLD.template_version THEN
      RAISE EXCEPTION 'F0_LEGAL_PUBLISHED_DOCUMENT_IMMUTABLE: published document % cannot be altered in place; create a new version instead',
        OLD.document_id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION production.school_legal_prevent_tenant_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.school_id IS DISTINCT FROM OLD.school_id THEN
    RAISE EXCEPTION 'F0_SCHOOL_LEGAL_TENANT_IMMUTABLE: tenant_id and school_id cannot be reassigned on %.%',
      TG_TABLE_SCHEMA, TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END;
$$;

-- ==============================================================================
-- DOMAIN A: CURRICULUM SERVER PLATFORM (CONTROL-PLANE BOUNDARY)
-- ==============================================================================

-- A1. Jurisdiction Compliance Profiles (Extensible, non-hardcoded)
CREATE TABLE IF NOT EXISTS control_plane.f0_legal_jurisdiction_profiles (
  jurisdiction_code TEXT PRIMARY KEY,
  country_code TEXT NOT NULL,
  country_name TEXT NOT NULL,
  subnational_region TEXT,
  primary_data_protection_law TEXT NOT NULL,
  regulatory_authority TEXT NOT NULL,
  regulatory_authority_website TEXT NOT NULL,
  child_consent_age_threshold INTEGER NOT NULL CHECK (child_consent_age_threshold BETWEEN 12 AND 21),
  requires_verified_guardian_below_age INTEGER NOT NULL CHECK (requires_verified_guardian_below_age BETWEEN 12 AND 21),
  breach_notification_window_hours INTEGER NOT NULL CHECK (breach_notification_window_hours > 0),
  electronic_communications_statute TEXT NOT NULL,
  education_child_protection_framework TEXT NOT NULL,
  cross_border_transfer_requirement TEXT NOT NULL,
  data_subject_rights_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  legal_review_status TEXT NOT NULL DEFAULT 'pending_local_counsel_review'
    CHECK (legal_review_status IN ('reviewed_baseline', 'pending_local_counsel_review')),
  uncertain_legal_matters_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A2. Master Legal Document Templates (Template lifecycle separated from document lifecycle)
CREATE TABLE IF NOT EXISTS control_plane.f0_legal_document_templates (
  template_id TEXT NOT NULL,
  template_version TEXT NOT NULL,
  domain TEXT NOT NULL CHECK (domain IN ('platform', 'school_instance', 'teachers_suite')),
  document_type TEXT NOT NULL,
  title TEXT NOT NULL,
  short_label TEXT NOT NULL,
  summary TEXT NOT NULL,
  template_status TEXT NOT NULL DEFAULT 'draft'
    CHECK (template_status IN ('draft', 'pending_legal_review', 'approved', 'published', 'superseded', 'withdrawn', 'archived')),
  language TEXT NOT NULL DEFAULT 'en',
  supported_jurisdictions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  applicable_roles_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  show_on_auth_pages BOOLEAN NOT NULL DEFAULT false,
  required_on_registration BOOLEAN NOT NULL DEFAULT false,
  is_optional_consent BOOLEAN NOT NULL DEFAULT false,
  consent_classification TEXT NOT NULL,
  purpose_code TEXT NOT NULL,
  legal_basis TEXT NOT NULL,
  default_event_type TEXT NOT NULL,
  data_role TEXT NOT NULL,
  controller_role_description TEXT NOT NULL,
  sections_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  reviewed_by_actor_id TEXT,
  reviewed_at TIMESTAMPTZ,
  approved_by_actor_id TEXT,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (template_id, template_version)
);

CREATE INDEX IF NOT EXISTS f0_legal_templates_domain_type_idx
  ON control_plane.f0_legal_document_templates (domain, document_type, template_status);

-- A3. Platform-Wide Legal Documents (Domain A)
CREATE TABLE IF NOT EXISTS control_plane.f0_platform_legal_documents (
  document_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL DEFAULT 'platform' CHECK (domain = 'platform'),
  owner_entity_name TEXT NOT NULL,
  document_type TEXT NOT NULL,
  title TEXT NOT NULL,
  short_label TEXT NOT NULL,
  summary TEXT NOT NULL,
  version_number TEXT NOT NULL,
  version_sequence INTEGER NOT NULL CHECK (version_sequence >= 1),
  jurisdiction_code TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en',
  effective_date TIMESTAMPTZ NOT NULL,
  publication_date TIMESTAMPTZ,
  review_date TIMESTAMPTZ NOT NULL,
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  template_id TEXT NOT NULL,
  template_version TEXT NOT NULL,
  template_status_at_generation TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'pending_legal_review', 'approved', 'published', 'superseded', 'withdrawn', 'archived')),
  change_impact_level TEXT NOT NULL DEFAULT 'no_user_action'
    CHECK (change_impact_level IN ('no_user_action', 'notification_only', 'new_acknowledgement', 'renewed_contractual_acceptance', 'new_explicit_consent')),
  change_summary TEXT,
  applicable_roles_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  show_on_auth_pages BOOLEAN NOT NULL DEFAULT false,
  required_on_registration BOOLEAN NOT NULL DEFAULT false,
  is_optional_consent BOOLEAN NOT NULL DEFAULT false,
  consent_classification TEXT NOT NULL,
  purpose_code TEXT NOT NULL,
  legal_basis TEXT NOT NULL,
  default_event_type TEXT NOT NULL,
  data_role TEXT NOT NULL,
  controller_role_description TEXT NOT NULL,
  data_rights_contact_email TEXT NOT NULL,
  data_rights_contact_address TEXT,
  missing_required_fields_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  sections_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  approval_metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  superseded_by_document_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (document_type, jurisdiction_code, language, version_number)
);

CREATE INDEX IF NOT EXISTS f0_platform_legal_docs_status_idx
  ON control_plane.f0_platform_legal_documents (document_type, status, jurisdiction_code);

DROP TRIGGER IF EXISTS trg_f0_platform_legal_docs_published_immutable
  ON control_plane.f0_platform_legal_documents;
CREATE TRIGGER trg_f0_platform_legal_docs_published_immutable
  BEFORE UPDATE ON control_plane.f0_platform_legal_documents
  FOR EACH ROW EXECUTE FUNCTION control_plane.f0_legal_prevent_published_document_mutation();

-- A4. Platform Legal Acceptance & Consent Evidence (Append-Only)
CREATE TABLE IF NOT EXISTS control_plane.f0_platform_legal_acceptances (
  event_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL DEFAULT 'platform' CHECK (domain = 'platform'),
  csuid TEXT NOT NULL,
  actor_user_id TEXT,
  tenant_id TEXT,
  school_id TEXT,
  application_instance_id TEXT,
  document_id TEXT NOT NULL REFERENCES control_plane.f0_platform_legal_documents(document_id) ON DELETE RESTRICT,
  document_type TEXT NOT NULL,
  document_version TEXT NOT NULL,
  document_hash TEXT NOT NULL CHECK (document_hash ~ '^[0-9a-f]{64}$'),
  user_role_at_time TEXT NOT NULL,
  purpose_code TEXT NOT NULL,
  consent_classification TEXT NOT NULL,
  legal_basis TEXT NOT NULL,
  event_type TEXT NOT NULL
    CHECK (event_type IN (
      'contractual_acceptance',
      'privacy_notice_acknowledgement',
      'mandatory_policy_acknowledgement',
      'explicit_optional_consent',
      'consent_withdrawal',
      'renewed_acceptance',
      'guardian_authorisation',
      'representative_acknowledgement'
    )),
  granted BOOLEAN NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  collection_method TEXT NOT NULL,
  subject_csuid TEXT,
  subject_student_id TEXT,
  guardian_authority_json JSONB,
  representative_authority_ref TEXT,
  withdrawn_event_id TEXT,
  withdrawal_timestamp TIMESTAMPTZ,
  withdrawal_reason TEXT,
  audit_metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS f0_platform_legal_acceptances_csuid_idx
  ON control_plane.f0_platform_legal_acceptances (csuid, occurred_at DESC);
CREATE INDEX IF NOT EXISTS f0_platform_legal_acceptances_doc_idx
  ON control_plane.f0_platform_legal_acceptances (document_id, csuid);

DROP TRIGGER IF EXISTS trg_f0_platform_legal_acceptances_append_only
  ON control_plane.f0_platform_legal_acceptances;
CREATE TRIGGER trg_f0_platform_legal_acceptances_append_only
  BEFORE UPDATE OR DELETE ON control_plane.f0_platform_legal_acceptances
  FOR EACH ROW EXECUTE FUNCTION control_plane.f0_legal_prevent_append_only_mutation();

-- A5. Continuous Legal Maintenance Change Campaigns
CREATE TABLE IF NOT EXISTS control_plane.f0_legal_change_campaigns (
  campaign_id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL,
  from_template_version TEXT NOT NULL,
  to_template_version TEXT NOT NULL,
  affected_domains_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  change_impact_level TEXT NOT NULL
    CHECK (change_impact_level IN ('no_user_action', 'notification_only', 'new_acknowledgement', 'renewed_contractual_acceptance', 'new_explicit_consent')),
  change_summary TEXT NOT NULL,
  proposed_document_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  campaign_status TEXT NOT NULL DEFAULT 'draft_generated_pending_legal_review'
    CHECK (campaign_status IN ('draft_generated_pending_legal_review', 'approved_ready_to_publish', 'published')),
  created_by_actor_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A6. Platform Legal Audit Events (Append-Only)
CREATE TABLE IF NOT EXISTS control_plane.f0_legal_audit_events (
  audit_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL CHECK (domain IN ('platform', 'school_instance', 'teachers_suite')),
  tenant_id TEXT,
  school_id TEXT,
  actor_csuid TEXT,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  target_document_id TEXT,
  target_event_id TEXT,
  details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS f0_legal_audit_events_occurred_idx
  ON control_plane.f0_legal_audit_events (domain, occurred_at DESC);

DROP TRIGGER IF EXISTS trg_f0_legal_audit_events_append_only
  ON control_plane.f0_legal_audit_events;
CREATE TRIGGER trg_f0_legal_audit_events_append_only
  BEFORE UPDATE OR DELETE ON control_plane.f0_legal_audit_events
  FOR EACH ROW EXECUTE FUNCTION control_plane.f0_legal_prevent_append_only_mutation();

-- ==============================================================================
-- DOMAIN B: PROVISIONED SCHOOL INSTANCES (TENANT-ISOLATED BOUNDARY)
-- ==============================================================================

-- B1. School-Specific Customized Legal Documents
CREATE TABLE IF NOT EXISTS production.school_legal_documents (
  document_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL DEFAULT 'school_instance' CHECK (domain = 'school_instance'),
  tenant_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  application_instance_id TEXT NOT NULL,
  owner_entity_name TEXT NOT NULL,
  document_type TEXT NOT NULL,
  title TEXT NOT NULL,
  short_label TEXT NOT NULL,
  summary TEXT NOT NULL,
  version_number TEXT NOT NULL,
  version_sequence INTEGER NOT NULL CHECK (version_sequence >= 1),
  jurisdiction_code TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en',
  effective_date TIMESTAMPTZ NOT NULL,
  publication_date TIMESTAMPTZ,
  review_date TIMESTAMPTZ NOT NULL,
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  template_id TEXT NOT NULL,
  template_version TEXT NOT NULL,
  template_status_at_generation TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_legal_review'
    CHECK (status IN ('draft', 'pending_legal_review', 'approved', 'published', 'superseded', 'withdrawn', 'archived')),
  change_impact_level TEXT NOT NULL DEFAULT 'no_user_action'
    CHECK (change_impact_level IN ('no_user_action', 'notification_only', 'new_acknowledgement', 'renewed_contractual_acceptance', 'new_explicit_consent')),
  change_summary TEXT,
  applicable_roles_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  show_on_auth_pages BOOLEAN NOT NULL DEFAULT false,
  required_on_registration BOOLEAN NOT NULL DEFAULT false,
  is_optional_consent BOOLEAN NOT NULL DEFAULT false,
  consent_classification TEXT NOT NULL,
  purpose_code TEXT NOT NULL,
  legal_basis TEXT NOT NULL,
  default_event_type TEXT NOT NULL,
  data_role TEXT NOT NULL,
  controller_role_description TEXT NOT NULL,
  data_rights_contact_email TEXT NOT NULL,
  data_rights_contact_address TEXT,
  missing_required_fields_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  sections_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  approval_metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  superseded_by_document_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, school_id, document_type, language, version_number)
);

CREATE INDEX IF NOT EXISTS school_legal_docs_tenant_school_idx
  ON production.school_legal_documents (tenant_id, school_id, status, document_type);

DROP TRIGGER IF EXISTS trg_school_legal_docs_tenant_immutable
  ON production.school_legal_documents;
CREATE TRIGGER trg_school_legal_docs_tenant_immutable
  BEFORE UPDATE ON production.school_legal_documents
  FOR EACH ROW EXECUTE FUNCTION production.school_legal_prevent_tenant_mutation();

DROP TRIGGER IF EXISTS trg_school_legal_docs_published_immutable
  ON production.school_legal_documents;
CREATE TRIGGER trg_school_legal_docs_published_immutable
  BEFORE UPDATE ON production.school_legal_documents
  FOR EACH ROW EXECUTE FUNCTION control_plane.f0_legal_prevent_published_document_mutation();

-- B2. School Legal Package Provisioning Readiness & Institutional Field Validation
CREATE TABLE IF NOT EXISTS production.school_legal_package_readiness (
  tenant_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  application_instance_id TEXT NOT NULL,
  jurisdiction_code TEXT NOT NULL,
  readiness_status TEXT NOT NULL DEFAULT 'generated_pending_institutional_review'
    CHECK (readiness_status IN (
      'generated_pending_institutional_review',
      'incomplete_institutional_profile',
      'approved_ready_for_publication',
      'published_active'
    )),
  infrastructure_provisioning_blocked BOOLEAN NOT NULL DEFAULT false CHECK (infrastructure_provisioning_blocked = false),
  legal_compliance_certified BOOLEAN NOT NULL DEFAULT false CHECK (legal_compliance_certified = false),
  total_documents_generated INTEGER NOT NULL DEFAULT 0 CHECK (total_documents_generated >= 0),
  published_documents_count INTEGER NOT NULL DEFAULT 0 CHECK (published_documents_count >= 0),
  pending_review_documents_count INTEGER NOT NULL DEFAULT 0 CHECK (pending_review_documents_count >= 0),
  missing_required_fields_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  missing_optional_fields_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_reviewed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, school_id)
);

DROP TRIGGER IF EXISTS trg_school_legal_readiness_tenant_immutable
  ON production.school_legal_package_readiness;
CREATE TRIGGER trg_school_legal_readiness_tenant_immutable
  BEFORE UPDATE ON production.school_legal_package_readiness
  FOR EACH ROW EXECUTE FUNCTION production.school_legal_prevent_tenant_mutation();

-- B3. School Legal Acceptances, Optional Consents, Withdrawals & Guardian Authorisations (Append-Only)
CREATE TABLE IF NOT EXISTS production.school_legal_acceptances_and_consents (
  event_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL DEFAULT 'school_instance' CHECK (domain = 'school_instance'),
  tenant_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  application_instance_id TEXT NOT NULL,
  csuid TEXT NOT NULL,
  actor_user_id TEXT,
  document_id TEXT NOT NULL REFERENCES production.school_legal_documents(document_id) ON DELETE RESTRICT,
  document_type TEXT NOT NULL,
  document_version TEXT NOT NULL,
  document_hash TEXT NOT NULL CHECK (document_hash ~ '^[0-9a-f]{64}$'),
  user_role_at_time TEXT NOT NULL,
  purpose_code TEXT NOT NULL,
  consent_classification TEXT NOT NULL,
  legal_basis TEXT NOT NULL,
  event_type TEXT NOT NULL
    CHECK (event_type IN (
      'contractual_acceptance',
      'privacy_notice_acknowledgement',
      'mandatory_policy_acknowledgement',
      'explicit_optional_consent',
      'consent_withdrawal',
      'renewed_acceptance',
      'guardian_authorisation',
      'representative_acknowledgement'
    )),
  granted BOOLEAN NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  collection_method TEXT NOT NULL,
  subject_csuid TEXT,
  subject_student_id TEXT,
  guardian_authority_json JSONB,
  representative_authority_ref TEXT,
  withdrawn_event_id TEXT,
  withdrawal_timestamp TIMESTAMPTZ,
  withdrawal_reason TEXT,
  audit_metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS school_legal_acceptances_tenant_csuid_idx
  ON production.school_legal_acceptances_and_consents (tenant_id, school_id, csuid, occurred_at DESC);
CREATE INDEX IF NOT EXISTS school_legal_acceptances_doc_idx
  ON production.school_legal_acceptances_and_consents (tenant_id, document_id, csuid);
CREATE INDEX IF NOT EXISTS school_legal_acceptances_subject_idx
  ON production.school_legal_acceptances_and_consents (tenant_id, school_id, subject_student_id)
  WHERE subject_student_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_school_legal_acceptances_append_only
  ON production.school_legal_acceptances_and_consents;
CREATE TRIGGER trg_school_legal_acceptances_append_only
  BEFORE UPDATE OR DELETE ON production.school_legal_acceptances_and_consents
  FOR EACH ROW EXECUTE FUNCTION control_plane.f0_legal_prevent_append_only_mutation();

-- B4. School Legal Audit Events (Append-Only, Tenant-Isolated)
CREATE TABLE IF NOT EXISTS production.school_legal_audit_events (
  audit_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL DEFAULT 'school_instance' CHECK (domain = 'school_instance'),
  tenant_id TEXT NOT NULL,
  school_id TEXT NOT NULL,
  actor_csuid TEXT,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  target_document_id TEXT,
  target_event_id TEXT,
  details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS school_legal_audit_tenant_idx
  ON production.school_legal_audit_events (tenant_id, school_id, occurred_at DESC);

DROP TRIGGER IF EXISTS trg_school_legal_audit_append_only
  ON production.school_legal_audit_events;
CREATE TRIGGER trg_school_legal_audit_append_only
  BEFORE UPDATE OR DELETE ON production.school_legal_audit_events
  FOR EACH ROW EXECUTE FUNCTION control_plane.f0_legal_prevent_append_only_mutation();

-- ==============================================================================
-- HARDENED ROW-LEVEL SECURITY (REVOKE PUBLIC + ENABLE + FORCE RLS)
-- ==============================================================================

-- Control-plane tables (Domain A)
DO $$
DECLARE
  cp_table TEXT;
BEGIN
  FOREACH cp_table IN ARRAY ARRAY[
    'f0_legal_jurisdiction_profiles',
    'f0_legal_document_templates',
    'f0_platform_legal_documents',
    'f0_platform_legal_acceptances',
    'f0_legal_change_campaigns',
    'f0_legal_audit_events'
  ]
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE control_plane.%I FROM PUBLIC', cp_table);
    EXECUTE format('ALTER TABLE control_plane.%I ENABLE ROW LEVEL SECURITY', cp_table);
    EXECUTE format('ALTER TABLE control_plane.%I FORCE ROW LEVEL SECURITY', cp_table);
    EXECUTE format('DROP POLICY IF EXISTS %I ON control_plane.%I', cp_table || '_control_plane_policy', cp_table);
    EXECUTE format(
      'CREATE POLICY %I ON control_plane.%I FOR ALL USING (production.is_verified_control_plane_context()) WITH CHECK (production.is_verified_control_plane_context())',
      cp_table || '_control_plane_policy',
      cp_table
    );
  END LOOP;
END
$$;

-- School-instance tenant-isolated tables (Domain B)
DO $$
DECLARE
  school_table TEXT;
BEGIN
  FOREACH school_table IN ARRAY ARRAY[
    'school_legal_documents',
    'school_legal_package_readiness',
    'school_legal_acceptances_and_consents',
    'school_legal_audit_events'
  ]
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE production.%I FROM PUBLIC', school_table);
    EXECUTE format('ALTER TABLE production.%I ENABLE ROW LEVEL SECURITY', school_table);
    EXECUTE format('ALTER TABLE production.%I FORCE ROW LEVEL SECURITY', school_table);
    EXECUTE format('DROP POLICY IF EXISTS %I ON production.%I', school_table || '_tenant_isolation_policy', school_table);
    EXECUTE format(
      'CREATE POLICY %I ON production.%I FOR ALL '
      || 'USING (production.is_verified_control_plane_context() OR (production.verified_authorization_context_kind() = ''tenant'' AND production.current_tenant_id() IS NOT NULL AND tenant_id::text = production.current_tenant_id()::text)) '
      || 'WITH CHECK (production.is_verified_control_plane_context() OR (production.verified_authorization_context_kind() = ''tenant'' AND production.current_tenant_id() IS NOT NULL AND tenant_id::text = production.current_tenant_id()::text))',
      school_table || '_tenant_isolation_policy',
      school_table
    );
  END LOOP;
END
$$;
