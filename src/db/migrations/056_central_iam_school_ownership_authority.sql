-- =============================================================================
-- Migration 056: Central IAM Authoritative School Ownership & Ownership-Authorisation
-- Forward-only, non-destructive, idempotent SQL migration.
--
-- Security Architecture:
--   1. Authoritative ownership records, immutable versions, authorised
--      representatives, sensitive verification evidence, signed assertions,
--      formal transfers, privileged appointments (Principal & ICT), and
--      append-only audit logs reside strictly in `control_plane.*` with
--      forced RLS restricted to `production.is_verified_control_plane_context()`.
--   2. School-instance databases NEVER store sensitive ownership evidence.
--      `production.school_local_ownership_mirrors` stores only non-sensitive
--      reconciled references; tenant contexts have read-only access and CANNOT
--      insert, update, transfer, or override central ownership or revocations.
--   3. DB triggers enforce:
--      - Immutability of `control_plane.school_ownership_versions` and
--        `control_plane.school_ownership_audit_logs`.
--      - Monotonic version reconciliation on `production.school_local_ownership_mirrors`
--        so stale data can never override a newer central revocation/transfer.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS control_plane;

-- -----------------------------------------------------------------------------
-- 1. Central School Ownership Registry (Authoritative Source of Truth)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.school_ownership_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_instance_id UUID NOT NULL UNIQUE,
  tenant_id UUID NOT NULL UNIQUE REFERENCES production.tenants(id) ON DELETE RESTRICT,
  application_instance_id UUID NOT NULL UNIQUE,
  school_registered_name TEXT NOT NULL CHECK (length(trim(school_registered_name)) BETWEEN 2 AND 255),
  legal_entity_id TEXT NOT NULL CHECK (length(trim(legal_entity_id)) BETWEEN 2 AND 160),
  legal_entity_name TEXT NOT NULL CHECK (length(trim(legal_entity_name)) BETWEEN 2 AND 255),
  legal_entity_registration_number TEXT,
  ownership_type TEXT NOT NULL CHECK (
    ownership_type IN (
      'individual', 'corporate', 'institutional',
      'partnership', 'trust_foundation', 'government_public'
    )
  ),
  verification_status TEXT NOT NULL DEFAULT 'pending_verification' CHECK (
    verification_status IN (
      'pending_verification', 'under_review', 'verified',
      'rejected', 'suspended', 'revoked', 'disputed'
    )
  ),
  authorisation_status TEXT NOT NULL DEFAULT 'pending_authorisation' CHECK (
    authorisation_status IN (
      'pending_authorisation', 'authorised', 'restricted',
      'suspended', 'revoked', 'transferred'
    )
  ),
  activation_state TEXT NOT NULL DEFAULT 'provisioned_pending_ownership' CHECK (
    activation_state IN (
      'provisioned_pending_ownership',
      'ownership_verified_pending_proprietor',
      'active_operational',
      'restricted_ownership_review',
      'suspended_ownership_revoked'
    )
  ),
  registration_transaction_id TEXT NOT NULL UNIQUE CHECK (length(trim(registration_transaction_id)) BETWEEN 6 AND 128),
  verified_by TEXT,
  verification_date TIMESTAMPTZ,
  effective_date TIMESTAMPTZ,
  review_or_expiry_date TIMESTAMPTZ,
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  previous_version_id UUID,
  local_proprietor_activated BOOLEAN NOT NULL DEFAULT false,
  local_proprietor_user_id UUID,
  suspension_reason TEXT,
  revocation_reason TEXT,
  dispute_reference TEXT,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    activation_state <> 'active_operational'
    OR (
      verification_status = 'verified'
      AND authorisation_status = 'authorised'
      AND local_proprietor_activated = true
    )
  )
);

CREATE INDEX IF NOT EXISTS cp_school_ownership_status_idx
  ON control_plane.school_ownership_records (verification_status, authorisation_status, activation_state);

-- -----------------------------------------------------------------------------
-- 2. Immutable Ownership Record Versions & Change History
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.school_ownership_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ownership_record_id UUID NOT NULL REFERENCES control_plane.school_ownership_records(id) ON DELETE RESTRICT,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  previous_version_id UUID REFERENCES control_plane.school_ownership_versions(id) ON DELETE RESTRICT,
  legal_entity_id TEXT NOT NULL,
  legal_entity_name TEXT NOT NULL,
  ownership_type TEXT NOT NULL,
  verification_status TEXT NOT NULL,
  authorisation_status TEXT NOT NULL,
  activation_state TEXT NOT NULL,
  change_type TEXT NOT NULL CHECK (
    change_type IN (
      'initial_registration',
      'verification_completed',
      'authorisation_granted',
      'representative_updated',
      'ownership_transferred',
      'ownership_suspended',
      'ownership_revoked',
      'ownership_disputed',
      'ownership_reinstated',
      'school_activated'
    )
  ),
  change_reason TEXT NOT NULL CHECK (length(trim(change_reason)) >= 3),
  transaction_id TEXT NOT NULL,
  actor_subject TEXT NOT NULL,
  snapshot_payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(snapshot_payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (ownership_record_id, version_number)
);

CREATE INDEX IF NOT EXISTS cp_school_ownership_versions_record_idx
  ON control_plane.school_ownership_versions (ownership_record_id, version_number DESC);

-- -----------------------------------------------------------------------------
-- 3. Authorised Ownership Representatives (Distinct from Legal Entity)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.school_ownership_representatives (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ownership_record_id UUID NOT NULL REFERENCES control_plane.school_ownership_records(id) ON DELETE CASCADE,
  school_instance_id UUID NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE RESTRICT,
  representative_subject TEXT NOT NULL CHECK (length(trim(representative_subject)) BETWEEN 2 AND 255),
  representative_email TEXT NOT NULL CHECK (length(trim(representative_email)) BETWEEN 3 AND 254),
  representative_full_name TEXT NOT NULL CHECK (length(trim(representative_full_name)) BETWEEN 2 AND 255),
  representative_role_title TEXT NOT NULL CHECK (length(trim(representative_role_title)) BETWEEN 2 AND 160),
  authority_scope TEXT[] NOT NULL DEFAULT ARRAY['proprietor_governance']::text[]
    CHECK (cardinality(authority_scope) >= 1),
  can_appoint_principal BOOLEAN NOT NULL DEFAULT true,
  can_approve_transfers BOOLEAN NOT NULL DEFAULT false,
  is_primary_proprietor BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'suspended', 'revoked')),
  verification_transaction_id TEXT NOT NULL,
  valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_until TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (valid_until IS NULL OR valid_until > valid_from)
);

CREATE UNIQUE INDEX IF NOT EXISTS cp_school_ownership_rep_active_uq
  ON control_plane.school_ownership_representatives (ownership_record_id, lower(representative_email))
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS cp_school_ownership_rep_tenant_idx
  ON control_plane.school_ownership_representatives (tenant_id, school_instance_id, status);

-- -----------------------------------------------------------------------------
-- 4. Authoritative Ownership Evidence (Strictly Central Security Boundary)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.school_ownership_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ownership_record_id UUID NOT NULL REFERENCES control_plane.school_ownership_records(id) ON DELETE CASCADE,
  evidence_type TEXT NOT NULL CHECK (
    evidence_type IN (
      'cac_certificate', 'ministry_approval', 'board_resolution',
      'deed_of_trust', 'government_id', 'transfer_instrument',
      'court_or_legal_clearance', 'appointment_letter'
    )
  ),
  document_reference TEXT NOT NULL CHECK (length(trim(document_reference)) BETWEEN 2 AND 255),
  sha256_checksum TEXT NOT NULL CHECK (sha256_checksum ~ '^[a-f0-9]{64}$'),
  storage_vault_uri TEXT NOT NULL CHECK (length(trim(storage_vault_uri)) BETWEEN 4 AND 500),
  issuer_authority TEXT,
  verification_status TEXT NOT NULL DEFAULT 'pending' CHECK (
    verification_status IN ('pending', 'verified', 'rejected', 'expired')
  ),
  verified_by TEXT,
  verified_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cp_school_ownership_evidence_record_idx
  ON control_plane.school_ownership_evidence (ownership_record_id, verification_status);

-- -----------------------------------------------------------------------------
-- 5. Signed Central Ownership Assertions (Anti-Replay & Revocation Tracking)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.school_ownership_assertions (
  assertion_id UUID PRIMARY KEY,
  ownership_record_id UUID NOT NULL REFERENCES control_plane.school_ownership_records(id) ON DELETE RESTRICT,
  ownership_record_version INTEGER NOT NULL CHECK (ownership_record_version >= 1),
  school_instance_id UUID NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE RESTRICT,
  application_instance_id UUID NOT NULL,
  audience TEXT NOT NULL,
  verified_owner_subject TEXT NOT NULL,
  ownership_entity_id TEXT NOT NULL,
  representative_id UUID REFERENCES control_plane.school_ownership_representatives(id) ON DELETE SET NULL,
  intended_operation TEXT NOT NULL CHECK (
    intended_operation IN (
      'activate_proprietor_membership',
      'complete_school_activation',
      'reconcile_ownership_transfer',
      'verify_principal_appointment',
      'verify_ict_designation'
    )
  ),
  verification_transaction_id TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  consumed_by_user_id UUID,
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT,
  issued_by TEXT NOT NULL,
  CHECK (expires_at > issued_at)
);

CREATE INDEX IF NOT EXISTS cp_school_ownership_assertions_lookup_idx
  ON control_plane.school_ownership_assertions (tenant_id, school_instance_id, ownership_record_id, expires_at DESC);

-- -----------------------------------------------------------------------------
-- 6. Formal Central Ownership Transfer Workflow
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.school_ownership_transfers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ownership_record_id UUID NOT NULL REFERENCES control_plane.school_ownership_records(id) ON DELETE RESTRICT,
  school_instance_id UUID NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE RESTRICT,
  application_instance_id UUID NOT NULL,
  transfer_transaction_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'initiated' CHECK (
    status IN (
      'initiated', 'new_owner_verified', 'evidence_verified',
      'pending_approvals', 'approved', 'completed',
      'disputed', 'rejected', 'cancelled'
    )
  ),
  from_legal_entity_id TEXT NOT NULL,
  from_legal_entity_name TEXT NOT NULL,
  from_owner_subject TEXT NOT NULL,
  to_legal_entity_id TEXT NOT NULL,
  to_legal_entity_name TEXT NOT NULL,
  to_ownership_type TEXT NOT NULL CHECK (
    to_ownership_type IN (
      'individual', 'corporate', 'institutional',
      'partnership', 'trust_foundation', 'government_public'
    )
  ),
  to_owner_subject TEXT NOT NULL,
  to_owner_email TEXT NOT NULL,
  to_owner_full_name TEXT NOT NULL,
  new_owner_identity_verified BOOLEAN NOT NULL DEFAULT false,
  transfer_evidence_verified BOOLEAN NOT NULL DEFAULT false,
  evidence_reference_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
  required_approvers TEXT[] NOT NULL DEFAULT ARRAY['current_owner_or_board', 'central_iam_super_admin']::text[],
  recorded_approvals JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(recorded_approvals) = 'array'),
  dispute_reason TEXT,
  initiated_by TEXT NOT NULL,
  initiated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cp_school_ownership_transfers_record_idx
  ON control_plane.school_ownership_transfers (ownership_record_id, status, initiated_at DESC);

-- -----------------------------------------------------------------------------
-- 7. Principal & Privileged ICT Staff Appointment Authority Chain
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.school_privileged_appointments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ownership_record_id UUID NOT NULL REFERENCES control_plane.school_ownership_records(id) ON DELETE RESTRICT,
  school_instance_id UUID NOT NULL,
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE RESTRICT,
  application_instance_id UUID NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('principal', 'ict_system_administrator')),
  appointee_subject TEXT NOT NULL,
  appointee_email TEXT NOT NULL,
  appointee_full_name TEXT NOT NULL,
  appointing_authority_subject TEXT NOT NULL,
  appointing_authority_type TEXT NOT NULL CHECK (
    appointing_authority_type IN ('legal_owner', 'authorised_representative', 'governing_body', 'central_iam')
  ),
  authority_scope TEXT[] NOT NULL DEFAULT '{}'::text[],
  forbids_platform_infrastructure_control BOOLEAN NOT NULL DEFAULT true
    CHECK (forbids_platform_infrastructure_control = true),
  status TEXT NOT NULL DEFAULT 'active' CHECK (
    status IN ('pending_verification', 'active', 'suspended', 'revoked', 'expired')
  ),
  effective_date TIMESTAMPTZ NOT NULL DEFAULT now(),
  expiry_date TIMESTAMPTZ,
  verification_transaction_id TEXT NOT NULL,
  local_registration_completed BOOLEAN NOT NULL DEFAULT false,
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (expiry_date IS NULL OR expiry_date > effective_date)
);

CREATE INDEX IF NOT EXISTS cp_school_privileged_appointments_lookup_idx
  ON control_plane.school_privileged_appointments (tenant_id, school_instance_id, role, status);

-- -----------------------------------------------------------------------------
-- 8. Append-Only Ownership Governance Audit Log
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.school_ownership_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ownership_record_id UUID REFERENCES control_plane.school_ownership_records(id) ON DELETE RESTRICT,
  school_instance_id UUID,
  tenant_id UUID,
  actor_subject TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  transaction_id TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cp_school_ownership_audit_idx
  ON control_plane.school_ownership_audit_logs (tenant_id, school_instance_id, occurred_at DESC);

-- -----------------------------------------------------------------------------
-- 9. Non-Sensitive Reconciled Local Mirror (Read-Only for School Tenant Contexts)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.school_local_ownership_mirrors (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_instance_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  ownership_record_id UUID NOT NULL,
  ownership_record_version INTEGER NOT NULL CHECK (ownership_record_version >= 1),
  legal_entity_name TEXT NOT NULL,
  ownership_type TEXT NOT NULL,
  verification_status TEXT NOT NULL,
  authorisation_status TEXT NOT NULL,
  activation_state TEXT NOT NULL,
  authorised_proprietor_subjects TEXT[] NOT NULL DEFAULT '{}'::text[],
  last_central_event_id TEXT NOT NULL,
  reconciled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, school_instance_id),
  UNIQUE (tenant_id, application_instance_id),
  FOREIGN KEY (tenant_id, application_instance_id)
    REFERENCES production.application_instances (tenant_id, id) ON DELETE CASCADE
);

-- Non-destructive extension to production.application_instances
ALTER TABLE production.application_instances
  ADD COLUMN IF NOT EXISTS ownership_activation_status TEXT NOT NULL DEFAULT 'provisioned_pending_ownership';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'production_app_instances_ownership_activation_status_chk'
  ) THEN
    ALTER TABLE production.application_instances
      ADD CONSTRAINT production_app_instances_ownership_activation_status_chk
      CHECK (
        ownership_activation_status IN (
          'provisioned_pending_ownership',
          'ownership_verified_pending_proprietor',
          'active_operational',
          'restricted_ownership_review',
          'suspended_ownership_revoked'
        )
      );
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 10. Immutability & Anti-Downgrade Reconciliation Triggers
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION control_plane.prevent_ownership_history_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Historical ownership version and audit records are immutable and cannot be modified or deleted.';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_ownership_version_mutation ON control_plane.school_ownership_versions;
CREATE TRIGGER trg_prevent_ownership_version_mutation
  BEFORE UPDATE OR DELETE ON control_plane.school_ownership_versions
  FOR EACH ROW EXECUTE FUNCTION control_plane.prevent_ownership_history_mutation();

DROP TRIGGER IF EXISTS trg_prevent_ownership_audit_mutation ON control_plane.school_ownership_audit_logs;
CREATE TRIGGER trg_prevent_ownership_audit_mutation
  BEFORE UPDATE OR DELETE ON control_plane.school_ownership_audit_logs
  FOR EACH ROW EXECUTE FUNCTION control_plane.prevent_ownership_history_mutation();

CREATE OR REPLACE FUNCTION production.enforce_monotonic_ownership_mirror_reconciliation()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.ownership_record_version < OLD.ownership_record_version THEN
    RAISE EXCEPTION 'Stale ownership version (%) cannot overwrite newer reconciled version (%).',
      NEW.ownership_record_version, OLD.ownership_record_version;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_monotonic_ownership_mirror ON production.school_local_ownership_mirrors;
CREATE TRIGGER trg_enforce_monotonic_ownership_mirror
  BEFORE UPDATE ON production.school_local_ownership_mirrors
  FOR EACH ROW EXECUTE FUNCTION production.enforce_monotonic_ownership_mirror_reconciliation();

-- -----------------------------------------------------------------------------
-- 11. Forced Row-Level Security (Strict Control-Plane Authority Boundary)
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOR tbl IN
    SELECT unnest(ARRAY[
      'control_plane.school_ownership_records',
      'control_plane.school_ownership_versions',
      'control_plane.school_ownership_representatives',
      'control_plane.school_ownership_evidence',
      'control_plane.school_ownership_assertions',
      'control_plane.school_ownership_transfers',
      'control_plane.school_privileged_appointments',
      'control_plane.school_ownership_audit_logs'
    ])
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS control_plane_only_access ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY control_plane_only_access ON %s FOR ALL USING (production.is_verified_control_plane_context()) WITH CHECK (production.is_verified_control_plane_context())',
      tbl
    );
  END LOOP;
END $$;

ALTER TABLE production.school_local_ownership_mirrors ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.school_local_ownership_mirrors FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mirror_tenant_read_only ON production.school_local_ownership_mirrors;
CREATE POLICY mirror_tenant_read_only ON production.school_local_ownership_mirrors
  FOR SELECT
  USING (
    production.is_verified_control_plane_context()
    OR (
      production.verified_authorization_context_kind() = 'tenant'
      AND tenant_id::text = production.current_tenant_id()
    )
  );

DROP POLICY IF EXISTS mirror_control_plane_write_only ON production.school_local_ownership_mirrors;
CREATE POLICY mirror_control_plane_write_only ON production.school_local_ownership_mirrors
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());
