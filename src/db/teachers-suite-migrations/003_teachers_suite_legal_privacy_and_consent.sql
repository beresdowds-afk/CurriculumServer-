-- =============================================================================
-- Migration 003: Independent Teacher's Suite Legal Documentation, Data Privacy
--                and Personal Consent Management (Domain C — F0-LDPCM)
-- =============================================================================
-- Target Database: Dedicated Teacher's Suite Cloud SQL PostgreSQL 17 instance.
-- Strictly isolated from central Supabase and school-instance databases.
--
-- Security Invariants:
--   - ENABLE ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY on every table.
--   - REVOKE ALL FROM PUBLIC on every table.
--   - Personal educator consent & audit records scoped strictly by
--     teachers_suite.current_owner_csuid() + immutable owner_csuid trigger.
--   - Append-only immutability trigger on acceptances_and_consents & legal_audit_events.
--   - Published-document immutability trigger preventing in-place alteration of
--     published Teachers Suite legal documents.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS teachers_suite;

CREATE OR REPLACE FUNCTION teachers_suite.prevent_published_legal_doc_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status IN ('published', 'superseded', 'withdrawn', 'archived') THEN
    IF NEW.content_hash IS DISTINCT FROM OLD.content_hash
       OR NEW.sections_json IS DISTINCT FROM OLD.sections_json
       OR NEW.version_number IS DISTINCT FROM OLD.version_number
       OR NEW.document_type IS DISTINCT FROM OLD.document_type THEN
      RAISE EXCEPTION 'TS_LEGAL_PUBLISHED_DOCUMENT_IMMUTABLE: published Teachers Suite legal document % cannot be mutated in place',
        OLD.document_id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- 1. Independent Teachers Suite Legal Documents (Domain C operative catalog)
CREATE TABLE IF NOT EXISTS teachers_suite.legal_documents (
  document_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL DEFAULT 'teachers_suite' CHECK (domain = 'teachers_suite'),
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
  applicable_roles_json JSONB NOT NULL DEFAULT '["independent_educator"]'::jsonb,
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
  sections_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  approval_metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  superseded_by_document_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (document_type, jurisdiction_code, language, version_number)
);

CREATE INDEX IF NOT EXISTS ts_legal_documents_status_idx
  ON teachers_suite.legal_documents (document_type, status, jurisdiction_code);

DROP TRIGGER IF EXISTS trg_ts_legal_documents_published_immutable
  ON teachers_suite.legal_documents;
CREATE TRIGGER trg_ts_legal_documents_published_immutable
  BEFORE UPDATE ON teachers_suite.legal_documents
  FOR EACH ROW EXECUTE FUNCTION teachers_suite.prevent_published_legal_doc_mutation();

-- 2. Personal Educator Legal Acceptances, Optional Consents & Withdrawals (Append-Only, Owner-Scoped)
CREATE TABLE IF NOT EXISTS teachers_suite.legal_acceptances_and_consents (
  event_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL DEFAULT 'teachers_suite' CHECK (domain = 'teachers_suite'),
  owner_csuid TEXT NOT NULL,
  document_id TEXT NOT NULL REFERENCES teachers_suite.legal_documents(document_id) ON DELETE RESTRICT,
  document_type TEXT NOT NULL,
  document_version TEXT NOT NULL,
  document_hash TEXT NOT NULL CHECK (document_hash ~ '^[0-9a-f]{64}$'),
  user_role_at_time TEXT NOT NULL DEFAULT 'independent_educator',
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
  withdrawn_event_id TEXT,
  withdrawal_timestamp TIMESTAMPTZ,
  withdrawal_reason TEXT,
  audit_metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS ts_legal_acceptances_owner_idx
  ON teachers_suite.legal_acceptances_and_consents (owner_csuid, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ts_legal_acceptances_doc_idx
  ON teachers_suite.legal_acceptances_and_consents (document_id, owner_csuid);

DROP TRIGGER IF EXISTS trg_ts_legal_acceptances_owner_immutable
  ON teachers_suite.legal_acceptances_and_consents;
CREATE TRIGGER trg_ts_legal_acceptances_owner_immutable
  BEFORE UPDATE ON teachers_suite.legal_acceptances_and_consents
  FOR EACH ROW EXECUTE FUNCTION teachers_suite.prevent_owner_csuid_change();

DROP TRIGGER IF EXISTS trg_ts_legal_acceptances_append_only
  ON teachers_suite.legal_acceptances_and_consents;
CREATE TRIGGER trg_ts_legal_acceptances_append_only
  BEFORE UPDATE OR DELETE ON teachers_suite.legal_acceptances_and_consents
  FOR EACH ROW EXECUTE FUNCTION teachers_suite.prevent_append_only_mutation();

-- 3. Teachers Suite Legal Audit Events (Append-Only, Owner-Scoped)
CREATE TABLE IF NOT EXISTS teachers_suite.legal_audit_events (
  audit_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL DEFAULT 'teachers_suite' CHECK (domain = 'teachers_suite'),
  owner_csuid TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  target_document_id TEXT,
  target_event_id TEXT,
  details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ts_legal_audit_owner_idx
  ON teachers_suite.legal_audit_events (owner_csuid, occurred_at DESC);

DROP TRIGGER IF EXISTS trg_ts_legal_audit_append_only
  ON teachers_suite.legal_audit_events;
CREATE TRIGGER trg_ts_legal_audit_append_only
  BEFORE UPDATE OR DELETE ON teachers_suite.legal_audit_events
  FOR EACH ROW EXECUTE FUNCTION teachers_suite.prevent_append_only_mutation();

-- Hardened Row-Level Security
REVOKE ALL ON TABLE teachers_suite.legal_documents FROM PUBLIC;
ALTER TABLE teachers_suite.legal_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE teachers_suite.legal_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ts_legal_documents_read_publish_policy ON teachers_suite.legal_documents;
CREATE POLICY ts_legal_documents_read_publish_policy
  ON teachers_suite.legal_documents
  FOR ALL
  USING (
    status = 'published'
    OR teachers_suite.is_service_lookup_context()
  )
  WITH CHECK (
    teachers_suite.is_service_lookup_context()
  );

DO $$
DECLARE
  ts_owner_table TEXT;
BEGIN
  FOREACH ts_owner_table IN ARRAY ARRAY[
    'legal_acceptances_and_consents',
    'legal_audit_events'
  ]
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE teachers_suite.%I FROM PUBLIC', ts_owner_table);
    EXECUTE format('ALTER TABLE teachers_suite.%I ENABLE ROW LEVEL SECURITY', ts_owner_table);
    EXECUTE format('ALTER TABLE teachers_suite.%I FORCE ROW LEVEL SECURITY', ts_owner_table);
    EXECUTE format('DROP POLICY IF EXISTS %I ON teachers_suite.%I', ts_owner_table || '_owner_policy', ts_owner_table);
    EXECUTE format(
      'CREATE POLICY %I ON teachers_suite.%I FOR ALL '
      || 'USING (owner_csuid = teachers_suite.current_owner_csuid() OR teachers_suite.is_service_lookup_context()) '
      || 'WITH CHECK (owner_csuid = teachers_suite.current_owner_csuid() OR teachers_suite.is_service_lookup_context())',
      ts_owner_table || '_owner_policy',
      ts_owner_table
    );
  END LOOP;
END
$$;
