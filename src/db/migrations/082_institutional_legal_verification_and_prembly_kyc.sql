-- =============================================================================
-- Migration 082: Institutional Legal Verification, School Registration Governance,
--                Educational Authorization & Deferred Individual Identity Verification
-- =============================================================================
-- Forward-only, additive, idempotent, Supabase PostgreSQL compatible.
-- NEVER edits historical Migration 056. Safely updates active_operational CHECK
-- constraint so institutional governance activation works without mandating an
-- individual proprietor, while preserving backward compatibility for legacy
-- local_proprietor_activated records.
--
-- Security & Privacy Boundaries:
--   - Sensitive verification records, provider references, and evidence metadata
--     live exclusively in control_plane.* protected by FORCE ROW LEVEL SECURITY
--     (production.is_verified_control_plane_context()).
--   - Raw NIN/BVN numbers and raw biometric payloads are NEVER stored in
--     production.* school-instance tables.
--   - production.school_local_ownership_mirrors receives ONLY non-sensitive
--     governance & verification status booleans.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS control_plane;
CREATE SCHEMA IF NOT EXISTS production;

-- -----------------------------------------------------------------------------
-- 1. Additive Governance & Verification Columns on control_plane.school_ownership_records
-- -----------------------------------------------------------------------------

ALTER TABLE control_plane.school_ownership_records
  ADD COLUMN IF NOT EXISTS governance_classification TEXT NOT NULL DEFAULT 'individual_proprietorship',
  ADD COLUMN IF NOT EXISTS jurisdiction_code TEXT NOT NULL DEFAULT 'NG',
  ADD COLUMN IF NOT EXISTS legal_entity_registry_id UUID NULL,
  ADD COLUMN IF NOT EXISTS institutional_activation_approved BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS institutional_onboarding_approved_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS educational_authorization_status TEXT NOT NULL DEFAULT 'not_submitted';

DO $$
DECLARE
  constraint_rec RECORD;
BEGIN
  -- Safely drop the historical unnamed CHECK constraint from Migration 056 that
  -- required local_proprietor_activated = true for activation_state = 'active_operational'.
  FOR constraint_rec IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'control_plane.school_ownership_records'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%active_operational%'
      AND pg_get_constraintdef(oid) LIKE '%local_proprietor_activated%'
      AND conname <> 'school_ownership_records_activation_state_institutional_chk'
  LOOP
    EXECUTE format(
      'ALTER TABLE control_plane.school_ownership_records DROP CONSTRAINT IF EXISTS %I',
      constraint_rec.conname
    );
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'control_plane.school_ownership_records'::regclass
      AND conname = 'school_ownership_records_activation_state_institutional_chk'
  ) THEN
    ALTER TABLE control_plane.school_ownership_records
      ADD CONSTRAINT school_ownership_records_activation_state_institutional_chk CHECK (
        activation_state <> 'active_operational'
        OR (
          verification_status = 'verified'
          AND authorisation_status = 'authorised'
          AND (
            institutional_activation_approved = TRUE
            OR local_proprietor_activated = TRUE
          )
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'control_plane.school_ownership_records'::regclass
      AND conname = 'school_ownership_records_governance_classification_chk'
  ) THEN
    ALTER TABLE control_plane.school_ownership_records
      ADD CONSTRAINT school_ownership_records_governance_classification_chk CHECK (
        governance_classification IN (
          'individual_proprietorship',
          'corporate_governance',
          'board_of_governors',
          'incorporated_trustees',
          'foundation_or_charitable_governance',
          'government_governance',
          'other_recognized_governance'
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'control_plane.school_ownership_records'::regclass
      AND conname = 'school_ownership_records_edu_auth_status_chk'
  ) THEN
    ALTER TABLE control_plane.school_ownership_records
      ADD CONSTRAINT school_ownership_records_edu_auth_status_chk CHECK (
        educational_authorization_status IN (
          'not_submitted',
          'pending_review',
          'verified',
          'manual_review',
          'rejected',
          'expired',
          'suspended',
          'revoked'
        )
      );
  END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 2. Additive Representative Authority & Deferred Individual KYC Columns
--    on control_plane.school_ownership_representatives
-- -----------------------------------------------------------------------------

ALTER TABLE control_plane.school_ownership_representatives
  ADD COLUMN IF NOT EXISTS representative_role TEXT NOT NULL DEFAULT 'authorized_representative',
  ADD COLUMN IF NOT EXISTS is_primary_legal_representative BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS authority_evidence_type TEXT NOT NULL DEFAULT 'appointment_letter',
  ADD COLUMN IF NOT EXISTS authority_evidence_ref TEXT NULL,
  ADD COLUMN IF NOT EXISTS authority_verification_status TEXT NOT NULL DEFAULT 'pending_review',
  ADD COLUMN IF NOT EXISTS authority_verified_by TEXT NULL,
  ADD COLUMN IF NOT EXISTS authority_verified_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS identity_verification_status TEXT NOT NULL DEFAULT 'not_started',
  ADD COLUMN IF NOT EXISTS grace_period_start_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS identity_verification_due_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS identity_verified_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS identity_verification_provider TEXT NULL,
  ADD COLUMN IF NOT EXISTS provider_reference TEXT NULL,
  ADD COLUMN IF NOT EXISTS last_reminder_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS compliance_restriction_status TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS extension_approved_by TEXT NULL,
  ADD COLUMN IF NOT EXISTS extension_reason TEXT NULL,
  ADD COLUMN IF NOT EXISTS extension_until TIMESTAMPTZ NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'control_plane.school_ownership_representatives'::regclass
      AND conname = 'school_ownership_reps_role_chk'
  ) THEN
    ALTER TABLE control_plane.school_ownership_representatives
      ADD CONSTRAINT school_ownership_reps_role_chk CHECK (
        representative_role IN (
          'proprietor',
          'principal',
          'headteacher',
          'board_chairman',
          'board_secretary',
          'director',
          'trustee',
          'authorized_representative',
          'government_authorized_officer'
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'control_plane.school_ownership_representatives'::regclass
      AND conname = 'school_ownership_reps_kyc_status_chk'
  ) THEN
    ALTER TABLE control_plane.school_ownership_representatives
      ADD CONSTRAINT school_ownership_reps_kyc_status_chk CHECK (
        identity_verification_status IN (
          'not_started',
          'pending',
          'in_progress',
          'verified',
          'manual_review',
          'failed',
          'overdue',
          'waived_by_authorized_policy'
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'control_plane.school_ownership_representatives'::regclass
      AND conname = 'school_ownership_reps_restriction_status_chk'
  ) THEN
    ALTER TABLE control_plane.school_ownership_representatives
      ADD CONSTRAINT school_ownership_reps_restriction_status_chk CHECK (
        compliance_restriction_status IN (
          'none',
          'sensitive_operations_restricted',
          'extended_grace_active',
          'waived_by_policy'
        )
      );
  END IF;
END
$$;

-- Extend allowed evidence types on control_plane.school_ownership_evidence additively
DO $$
DECLARE
  constraint_rec RECORD;
BEGIN
  FOR constraint_rec IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'control_plane.school_ownership_evidence'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%evidence_type%'
      AND conname <> 'school_ownership_evidence_type_v2_chk'
  LOOP
    EXECUTE format(
      'ALTER TABLE control_plane.school_ownership_evidence DROP CONSTRAINT IF EXISTS %I',
      constraint_rec.conname
    );
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'control_plane.school_ownership_evidence'::regclass
      AND conname = 'school_ownership_evidence_type_v2_chk'
  ) THEN
    ALTER TABLE control_plane.school_ownership_evidence
      ADD CONSTRAINT school_ownership_evidence_type_v2_chk CHECK (
        evidence_type IN (
          'cac_registration',
          'incorporated_trustees_certificate',
          'ministry_of_education_approval',
          'school_operating_license',
          'accreditation_certificate',
          'regulatory_correspondence',
          'government_establishment_record',
          'proprietor_identity',
          'board_resolution',
          'appointment_letter',
          'delegation_letter',
          'signed_authorisation_letter',
          'transfer_deed',
          'court_order',
          'other_legal_evidence'
        )
      );
  END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 3. Authoritative Legal Entities Registry (One Legal Entity -> Many Schools)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.legal_entities (
  legal_entity_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  jurisdiction_code TEXT NOT NULL DEFAULT 'NG',
  entity_classification TEXT NOT NULL CHECK (entity_classification IN (
    'individual_proprietor',
    'incorporated_company',
    'incorporated_trustees',
    'registered_foundation',
    'partnership',
    'government_institution',
    'public_educational_authority',
    'other_recognized_legal_entity'
  )),
  legal_name TEXT NOT NULL,
  registry_authority TEXT NOT NULL,
  registration_number TEXT NULL,
  normalized_registration_number TEXT NULL,
  cac_company_type TEXT NULL CHECK (cac_company_type IS NULL OR cac_company_type IN ('RC', 'BN', 'IT')),
  cac_required BOOLEAN NOT NULL DEFAULT TRUE,
  verification_status TEXT NOT NULL DEFAULT 'not_submitted' CHECK (verification_status IN (
    'not_submitted',
    'pending_verification',
    'verified',
    'manual_review',
    'failed',
    'expired',
    'revoked'
  )),
  verification_method TEXT NULL,
  verification_provider TEXT NULL,
  provider_reference TEXT NULL,
  registry_entity_status TEXT NULL,
  registered_address TEXT NULL,
  evidence_document_ref TEXT NULL,
  evidence_expires_at TIMESTAMPTZ NULL,
  verified_by TEXT NULL,
  verified_at TIMESTAMPTZ NULL,
  review_notes TEXT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Prevent duplicate legal entity registrations for the same jurisdiction + registry + registration number
CREATE UNIQUE INDEX IF NOT EXISTS uq_control_plane_legal_entities_registry_number
  ON control_plane.legal_entities (jurisdiction_code, lower(registry_authority), normalized_registration_number)
  WHERE normalized_registration_number IS NOT NULL AND verification_status <> 'revoked';

CREATE INDEX IF NOT EXISTS idx_control_plane_legal_entities_status
  ON control_plane.legal_entities (jurisdiction_code, verification_status);

-- -----------------------------------------------------------------------------
-- 4. School <-> Legal Entity Relationship Links (Supports Multi-School Groups)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.school_legal_entity_links (
  link_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  tenant_id UUID NOT NULL,
  legal_entity_id UUID NOT NULL REFERENCES control_plane.legal_entities(legal_entity_id) ON DELETE RESTRICT,
  school_registered_name TEXT NOT NULL,
  campus_or_branch_label TEXT NULL,
  relationship_type TEXT NOT NULL DEFAULT 'sole_operated_school' CHECK (relationship_type IN (
    'sole_operated_school',
    'multi_school_group_member',
    'branch_campus',
    'trustee_operated_school',
    'government_operated_school'
  )),
  relationship_verified BOOLEAN NOT NULL DEFAULT FALSE,
  relationship_evidence_ref TEXT NULL,
  verified_by TEXT NULL,
  verified_at TIMESTAMPTZ NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_school_legal_entity_active_school
  ON control_plane.school_legal_entity_links (school_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_school_legal_entity_links_entity
  ON control_plane.school_legal_entity_links (legal_entity_id, status);

-- -----------------------------------------------------------------------------
-- 5. Separate Educational Registration / Ministry of Education Authorizations
--    (CAC NEVER satisfies educational authorization; uploaded docs start pending_review)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.school_educational_authorizations (
  authorization_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  tenant_id UUID NOT NULL,
  jurisdiction_code TEXT NOT NULL DEFAULT 'NG',
  subdivision_code TEXT NULL,
  issuing_authority TEXT NOT NULL,
  certificate_type TEXT NOT NULL,
  certificate_number TEXT NOT NULL,
  school_name_on_certificate TEXT NOT NULL,
  issue_date DATE NULL,
  expiry_date DATE NULL,
  evidence_document_ref TEXT NULL,
  document_upload_status TEXT NOT NULL DEFAULT 'uploaded_pending_verification' CHECK (document_upload_status IN (
    'uploaded_pending_verification',
    'verified',
    'rejected',
    'expired'
  )),
  verification_status TEXT NOT NULL DEFAULT 'pending_review' CHECK (verification_status IN (
    'not_submitted',
    'pending_review',
    'verified',
    'manual_review',
    'rejected',
    'expired',
    'suspended',
    'revoked'
  )),
  verification_method TEXT NULL,
  provider_reference TEXT NULL,
  reviewer_actor TEXT NULL,
  review_notes TEXT NULL,
  verified_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_school_edu_auth_school
  ON control_plane.school_educational_authorizations (school_id, verification_status);

CREATE INDEX IF NOT EXISTS idx_school_edu_auth_jurisdiction
  ON control_plane.school_educational_authorizations (jurisdiction_code, subdivision_code, verification_status);

-- -----------------------------------------------------------------------------
-- 6. Institutional Governance Records
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.institutional_governance_records (
  governance_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  tenant_id UUID NOT NULL,
  legal_entity_id UUID NOT NULL REFERENCES control_plane.legal_entities(legal_entity_id) ON DELETE RESTRICT,
  governance_classification TEXT NOT NULL CHECK (governance_classification IN (
    'individual_proprietorship',
    'corporate_governance',
    'board_of_governors',
    'incorporated_trustees',
    'foundation_or_charitable_governance',
    'government_governance',
    'other_recognized_governance'
  )),
  governing_body_name TEXT NULL,
  requires_individual_proprietor BOOLEAN NOT NULL DEFAULT FALSE,
  primary_representative_id UUID NULL,
  authority_evidence_ref TEXT NULL,
  authority_verified BOOLEAN NOT NULL DEFAULT FALSE,
  effective_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  effective_to TIMESTAMPTZ NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'suspended', 'revoked')),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_inst_governance_active_school
  ON control_plane.institutional_governance_records (school_id)
  WHERE status = 'active';

-- -----------------------------------------------------------------------------
-- 7. Institutional & Individual Verification Transactions (Minimized PII, Monotonic Events)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.institutional_verification_transactions (
  transaction_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  tenant_id UUID NOT NULL,
  legal_entity_id UUID NULL REFERENCES control_plane.legal_entities(legal_entity_id) ON DELETE SET NULL,
  representative_id UUID NULL,
  category TEXT NOT NULL CHECK (category IN (
    'institutional_legal_entity',
    'educational_authorization',
    'representative_authority',
    'individual_kyc'
  )),
  provider TEXT NOT NULL,
  method TEXT NOT NULL,
  provider_reference TEXT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'initiated',
    'pending',
    'verified',
    'manual_review',
    'failed',
    'not_configured',
    'manual_verification_required'
  )),
  evidence_ref TEXT NULL,
  reviewer_actor TEXT NULL,
  provider_event_timestamp TIMESTAMPTZ NULL,
  normalized_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_inst_verif_tx_school
  ON control_plane.institutional_verification_transactions (school_id, category, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_inst_verif_tx_provider_ref
  ON control_plane.institutional_verification_transactions (provider, provider_reference)
  WHERE provider_reference IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 8. Signed, Idempotent Verification Webhook Events Ledger
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.verification_webhook_events (
  webhook_event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  provider_reference TEXT NULL,
  event_type TEXT NOT NULL,
  signature_verified BOOLEAN NOT NULL DEFAULT FALSE,
  payload_sha256 TEXT NOT NULL,
  event_timestamp TIMESTAMPTZ NULL,
  processing_status TEXT NOT NULL CHECK (processing_status IN (
    'processed',
    'duplicate_ignored',
    'rejected_signature',
    'rejected_replay',
    'stale_ignored',
    'failed'
  )),
  reconciled_transaction_id UUID NULL REFERENCES control_plane.institutional_verification_transactions(transaction_id) ON DELETE SET NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ NULL,
  CONSTRAINT uq_verification_webhook_provider_event UNIQUE (provider, provider_event_id)
);

CREATE INDEX IF NOT EXISTS idx_verification_webhook_provider_ref
  ON control_plane.verification_webhook_events (provider, provider_reference, received_at DESC);

-- -----------------------------------------------------------------------------
-- 9. Central Institutional Compliance Policy (Configurable 6-Month Grace Period)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.institutional_compliance_policies (
  policy_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_version INTEGER NOT NULL UNIQUE,
  policy_name TEXT NOT NULL,
  grace_period_months INTEGER NOT NULL DEFAULT 6 CHECK (grace_period_months >= 1 AND grace_period_months <= 24),
  reminder_days_before_deadline INTEGER[] NOT NULL DEFAULT ARRAY[30, 14, 7, 0],
  overdue_reminder_interval_days INTEGER NOT NULL DEFAULT 14 CHECK (overdue_reminder_interval_days >= 1),
  max_extension_months INTEGER NOT NULL DEFAULT 6 CHECK (max_extension_months >= 1 AND max_extension_months <= 12),
  restricted_operations_when_unverified TEXT[] NOT NULL DEFAULT ARRAY[
    'legal_ownership_transfer',
    'change_primary_legal_representative',
    'high_risk_governance_change',
    'sensitive_contractual_financial_authority_change',
    'grant_privileged_central_admin',
    'institution_authorization_revocation'
  ],
  restrict_ordinary_school_operations BOOLEAN NOT NULL DEFAULT FALSE CHECK (restrict_ordinary_school_operations = FALSE),
  auto_shutdown_school_on_overdue_kyc BOOLEAN NOT NULL DEFAULT FALSE CHECK (auto_shutdown_school_on_overdue_kyc = FALSE),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by TEXT NOT NULL DEFAULT 'system_migration_082',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO control_plane.institutional_compliance_policies (
  policy_version,
  policy_name,
  grace_period_months,
  reminder_days_before_deadline,
  overdue_reminder_interval_days,
  max_extension_months,
  is_active,
  updated_by
)
VALUES (
  1,
  'Default Institutional Onboarding & Deferred Individual KYC Policy',
  6,
  ARRAY[30, 14, 7, 0],
  14,
  6,
  TRUE,
  'system_migration_082'
)
ON CONFLICT (policy_version) DO NOTHING;

-- -----------------------------------------------------------------------------
-- 10. Representative Deferred KYC Compliance Reminders Ledger
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.representative_kyc_reminders (
  reminder_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  tenant_id UUID NOT NULL,
  representative_id UUID NOT NULL,
  reminder_kind TEXT NOT NULL CHECK (reminder_kind IN (
    '30_days_before',
    '14_days_before',
    '7_days_before',
    'on_deadline',
    'overdue_periodic'
  )),
  scheduled_for TIMESTAMPTZ NOT NULL,
  dispatched_at TIMESTAMPTZ NULL,
  delivery_channel TEXT NOT NULL CHECK (delivery_channel IN (
    'email',
    'sms',
    'in_app_notification',
    'compliance_queue'
  )),
  delivery_status TEXT NOT NULL DEFAULT 'scheduled' CHECK (delivery_status IN (
    'scheduled',
    'dispatched',
    'failed',
    'suppressed_already_verified'
  )),
  recipient_email TEXT NOT NULL,
  message_summary TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rep_kyc_reminders_rep
  ON control_plane.representative_kyc_reminders (representative_id, reminder_kind, scheduled_for DESC);

-- -----------------------------------------------------------------------------
-- 11. Immutable Institutional Verification Audit Log
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS control_plane.institutional_verification_audit_logs (
  audit_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NULL,
  tenant_id UUID NULL,
  legal_entity_id UUID NULL,
  representative_id UUID NULL,
  event_type TEXT NOT NULL,
  actor_identity TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'denied', 'manual_review', 'failed')),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_inst_verif_audit_school
  ON control_plane.institutional_verification_audit_logs (school_id, created_at DESC);

CREATE OR REPLACE FUNCTION control_plane.prevent_institutional_verification_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'control_plane.institutional_verification_audit_logs is append-only and cannot be modified or deleted.';
END;
$$;

DROP TRIGGER IF EXISTS trg_inst_verif_audit_immutable ON control_plane.institutional_verification_audit_logs;
CREATE TRIGGER trg_inst_verif_audit_immutable
  BEFORE UPDATE OR DELETE ON control_plane.institutional_verification_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION control_plane.prevent_institutional_verification_audit_mutation();

-- -----------------------------------------------------------------------------
-- 12. Non-Sensitive Read-Only Mirror Extension (ZERO PII / ZERO Biometrics / ZERO Docs)
-- -----------------------------------------------------------------------------

ALTER TABLE production.school_local_ownership_mirrors
  ADD COLUMN IF NOT EXISTS governance_classification TEXT NOT NULL DEFAULT 'individual_proprietorship',
  ADD COLUMN IF NOT EXISTS legal_entity_verified BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS educational_authorization_verified BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS institutional_activation_approved BOOLEAN NOT NULL DEFAULT FALSE;

-- -----------------------------------------------------------------------------
-- 13. Strict Row-Level Security on All New Control-Plane Tables
-- -----------------------------------------------------------------------------

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'legal_entities',
    'school_legal_entity_links',
    'school_educational_authorizations',
    'institutional_governance_records',
    'institutional_verification_transactions',
    'verification_webhook_events',
    'institutional_compliance_policies',
    'representative_kyc_reminders',
    'institutional_verification_audit_logs'
  ]
  LOOP
    EXECUTE format('ALTER TABLE control_plane.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE control_plane.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS control_plane_only_policy ON control_plane.%I', tbl);
    EXECUTE format(
      'CREATE POLICY control_plane_only_policy ON control_plane.%I USING (production.is_verified_control_plane_context()) WITH CHECK (production.is_verified_control_plane_context())',
      tbl
    );
  END LOOP;
END
$$;
