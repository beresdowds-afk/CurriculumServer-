-- ============================================================================
-- Migration 103: CMAG Educational Content Distribution (ECD) Upgrade
-- ============================================================================
-- Extends the Central Messaging and Authentication Gateway (CMAG) inside the
-- existing central Supabase PostgreSQL database with:
--   1. First-class 'educational_content' message classification and ECD
--      lifecycle states ('pending_authorization', 'authorized', 'revoked').
--   2. Tenant-isolated verified Student & Guardian WhatsApp destination registry.
--   3. NDPA-compliant explicit consent records (including minor/guardian consent).
--   4. Educational distribution batch & individual private recipient job tables.
--   5. Signed, revocable secure learning link tokens (hashed at rest).
--   6. Immutable revocation & authorization audit ledger.
--   7. RBAC permissions for teachers and school administrators.
--   8. WhatsApp Business template catalog entries for educational releases.
--
-- Strictly preserves central PostgreSQL allocation, FORCE RLS, and context-kind
-- verified tenant isolation. No nested BEGIN/COMMIT.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Extend existing CMAG outbox & template CHECK constraints
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  c_name text;
BEGIN
  -- 1a. production.notification_outbox: classification & status
  IF to_regclass('production.notification_outbox') IS NOT NULL THEN
    FOR c_name IN
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'production.notification_outbox'::regclass
        AND contype = 'c'
        AND (
          pg_get_constraintdef(oid) ILIKE '%classification%'
          OR (pg_get_constraintdef(oid) ILIKE '%status%' AND pg_get_constraintdef(oid) ILIKE '%queued%')
        )
    LOOP
      EXECUTE format('ALTER TABLE production.notification_outbox DROP CONSTRAINT IF EXISTS %I', c_name);
    END LOOP;

    ALTER TABLE production.notification_outbox
      ADD CONSTRAINT notification_outbox_classification_ecd_chk
      CHECK (classification IN ('authentication', 'transactional', 'broadcast', 'emergency', 'marketing', 'educational_content'));

    ALTER TABLE production.notification_outbox
      ADD CONSTRAINT notification_outbox_status_ecd_chk
      CHECK (status IN (
        'pending', 'pending_authorization', 'authorized', 'queued', 'processing',
        'submitted', 'accepted', 'sent', 'delivered', 'read',
        'retry_scheduled', 'failed', 'dead_letter', 'expired', 'cancelled', 'revoked'
      ));
  END IF;

  -- 1b. control_plane.cmag_platform_outbox: classification & status
  IF to_regclass('control_plane.cmag_platform_outbox') IS NOT NULL THEN
    FOR c_name IN
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'control_plane.cmag_platform_outbox'::regclass
        AND contype = 'c'
        AND (
          pg_get_constraintdef(oid) ILIKE '%classification%'
          OR (pg_get_constraintdef(oid) ILIKE '%status%' AND pg_get_constraintdef(oid) ILIKE '%queued%')
        )
    LOOP
      EXECUTE format('ALTER TABLE control_plane.cmag_platform_outbox DROP CONSTRAINT IF EXISTS %I', c_name);
    END LOOP;

    ALTER TABLE control_plane.cmag_platform_outbox
      ADD CONSTRAINT cmag_platform_outbox_classification_ecd_chk
      CHECK (classification IN ('authentication', 'transactional', 'broadcast', 'emergency', 'marketing', 'educational_content'));

    ALTER TABLE control_plane.cmag_platform_outbox
      ADD CONSTRAINT cmag_platform_outbox_status_ecd_chk
      CHECK (status IN (
        'pending_authorization', 'authorized', 'queued', 'processing',
        'submitted', 'accepted', 'sent', 'delivered', 'read',
        'retry_scheduled', 'failed', 'dead_letter', 'expired', 'cancelled', 'revoked'
      ));
  END IF;

  -- 1c. production.cmag_message_templates: classification
  IF to_regclass('production.cmag_message_templates') IS NOT NULL THEN
    FOR c_name IN
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'production.cmag_message_templates'::regclass
        AND contype = 'c'
        AND pg_get_constraintdef(oid) ILIKE '%classification%'
    LOOP
      EXECUTE format('ALTER TABLE production.cmag_message_templates DROP CONSTRAINT IF EXISTS %I', c_name);
    END LOOP;

    ALTER TABLE production.cmag_message_templates
      ADD CONSTRAINT cmag_message_templates_classification_ecd_chk
      CHECK (classification IN ('authentication', 'transactional', 'broadcast', 'emergency', 'marketing', 'educational_content'));
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. Verified Student & Authorized Guardian WhatsApp Destinations
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.cmag_ecd_student_destinations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  destination_owner_type TEXT NOT NULL CHECK (destination_owner_type IN ('student', 'guardian')),
  guardian_id TEXT,
  guardian_relationship TEXT,
  phone_e164 TEXT NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  phone_masked TEXT NOT NULL,
  verification_status TEXT NOT NULL DEFAULT 'pending_verification'
    CHECK (verification_status IN ('pending_verification', 'verified', 'rejected', 'revoked')),
  verification_challenge_id TEXT,
  verified_at TIMESTAMPTZ,
  verified_by TEXT,
  whatsapp_window_expires_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmag_ecd_dest_guardian_chk CHECK (
    (destination_owner_type = 'guardian' AND guardian_id IS NOT NULL AND length(trim(guardian_id)) > 0)
    OR (destination_owner_type = 'student' AND guardian_id IS NULL)
  ),
  UNIQUE (tenant_id, student_id, destination_owner_type, phone_e164)
);

CREATE INDEX IF NOT EXISTS cmag_ecd_student_destinations_lookup_idx
  ON production.cmag_ecd_student_destinations (tenant_id, school_id, student_id, verification_status, is_active);

-- ----------------------------------------------------------------------------
-- 3. NDPA-Compliant Educational Messaging Consent Records
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.cmag_ecd_consents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  student_is_minor BOOLEAN NOT NULL DEFAULT TRUE,
  consent_subject_type TEXT NOT NULL CHECK (consent_subject_type IN ('student', 'minor_via_guardian')),
  consenting_person_id TEXT NOT NULL,
  consenting_person_name TEXT NOT NULL,
  relationship_to_student TEXT NOT NULL
    CHECK (relationship_to_student IN ('self', 'mother', 'father', 'legal_guardian', 'sponsor', 'authorized_guardian')),
  destination_id UUID REFERENCES production.cmag_ecd_student_destinations(id) ON DELETE SET NULL,
  channel TEXT NOT NULL DEFAULT 'whatsapp' CHECK (channel IN ('whatsapp', 'sms', 'email')),
  consent_scope TEXT NOT NULL DEFAULT 'educational_content_whatsapp'
    CHECK (consent_scope IN ('educational_content_whatsapp', 'educational_content_all_channels')),
  consent_source TEXT NOT NULL
    CHECK (consent_source IN ('student_portal', 'guardian_portal', 'school_admin_verified_form', 'whatsapp_opt_in')),
  consent_status TEXT NOT NULL DEFAULT 'granted'
    CHECK (consent_status IN ('granted', 'withdrawn')),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  withdrawn_at TIMESTAMPTZ,
  withdrawal_reason TEXT,
  recorded_by TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cmag_ecd_consent_minor_guardian_chk CHECK (
    (NOT student_is_minor)
    OR (consent_subject_type = 'minor_via_guardian' AND relationship_to_student <> 'self')
  ),
  CONSTRAINT cmag_ecd_consent_withdrawn_ts_chk CHECK (
    (consent_status = 'granted' AND withdrawn_at IS NULL)
    OR (consent_status = 'withdrawn' AND withdrawn_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS cmag_ecd_consents_active_idx
  ON production.cmag_ecd_consents (tenant_id, school_id, student_id, channel, consent_status, granted_at DESC);

-- ----------------------------------------------------------------------------
-- 4. Educational Content Distribution Requests (Header)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.cmag_ecd_distributions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id TEXT NOT NULL,
  application_instance_id TEXT,
  publication_id TEXT NOT NULL,
  publication_version INTEGER NOT NULL CHECK (publication_version >= 1),
  content_type TEXT NOT NULL CHECK (content_type IN ('lesson_note', 'f16_lecture_note', 'f18_student_publication')),
  content_id TEXT NOT NULL,
  content_version INTEGER NOT NULL CHECK (content_version >= 1),
  teacher_csuid TEXT NOT NULL,
  teacher_user_id TEXT,
  subject TEXT NOT NULL,
  class_grade TEXT NOT NULL,
  academic_session TEXT NOT NULL,
  term TEXT NOT NULL,
  title_sanitized TEXT NOT NULL,
  recipient_scope TEXT NOT NULL
    CHECK (recipient_scope IN ('individual_student', 'multiple_students', 'class', 'subject', 'authorized_group')),
  channel TEXT NOT NULL DEFAULT 'whatsapp' CHECK (channel IN ('whatsapp', 'sms', 'email')),
  delivery_format TEXT NOT NULL
    CHECK (delivery_format IN ('whatsapp_formatted', 'pdf_lesson_note', 'secure_learning_link', 'multimedia_bundle')),
  provider_id TEXT NOT NULL DEFAULT 'meta_whatsapp',
  template_key TEXT,
  scheduled_for TIMESTAMPTZ,
  confirmed_class_wide BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'pending_authorization'
    CHECK (status IN (
      'pending_authorization', 'authorized', 'queued', 'processing',
      'partially_delivered', 'completed', 'failed', 'cancelled', 'revoked'
    )),
  idempotency_key TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  f18_authorization_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  total_requested INTEGER NOT NULL DEFAULT 0 CHECK (total_requested >= 0),
  eligible_count INTEGER NOT NULL DEFAULT 0 CHECK (eligible_count >= 0),
  ineligible_count INTEGER NOT NULL DEFAULT 0 CHECK (ineligible_count >= 0),
  revoked_at TIMESTAMPTZ,
  revoked_by TEXT,
  revoked_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS cmag_ecd_distributions_pub_idx
  ON production.cmag_ecd_distributions (tenant_id, publication_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS cmag_ecd_distributions_teacher_idx
  ON production.cmag_ecd_distributions (tenant_id, teacher_csuid, created_at DESC);

-- ----------------------------------------------------------------------------
-- 5. Individual Private Recipient Delivery Jobs (Never Group Messaging)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.cmag_ecd_recipient_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id TEXT NOT NULL,
  distribution_id UUID NOT NULL REFERENCES production.cmag_ecd_distributions(id) ON DELETE CASCADE,
  outbox_id UUID REFERENCES production.notification_outbox(id) ON DELETE SET NULL,
  publication_id TEXT NOT NULL,
  publication_version INTEGER NOT NULL CHECK (publication_version >= 1),
  student_id TEXT NOT NULL,
  recipient_kind TEXT NOT NULL CHECK (recipient_kind IN ('student', 'guardian')),
  guardian_id TEXT,
  destination_id UUID REFERENCES production.cmag_ecd_student_destinations(id) ON DELETE SET NULL,
  destination_masked TEXT,
  consent_id UUID REFERENCES production.cmag_ecd_consents(id) ON DELETE SET NULL,
  provider_id TEXT NOT NULL DEFAULT 'meta_whatsapp',
  provider_message_id TEXT,
  delivery_format TEXT NOT NULL
    CHECK (delivery_format IN ('whatsapp_formatted', 'pdf_lesson_note', 'secure_learning_link', 'multimedia_bundle')),
  status TEXT NOT NULL DEFAULT 'pending_authorization'
    CHECK (status IN (
      'pending_authorization', 'authorized', 'queued', 'processing',
      'submitted', 'sent', 'delivered', 'read',
      'retry_scheduled', 'failed', 'cancelled', 'revoked', 'ineligible'
    )),
  authorization_decision TEXT NOT NULL DEFAULT 'pending'
    CHECK (authorization_decision IN ('pending', 'authorized', 'denied_layer_a', 'denied_layer_b')),
  ineligibility_reason TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error_code TEXT,
  last_error_message TEXT,
  optional_media_warnings JSONB NOT NULL DEFAULT '[]'::jsonb,
  idempotency_key TEXT NOT NULL,
  scheduled_for TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS cmag_ecd_recipient_jobs_dist_idx
  ON production.cmag_ecd_recipient_jobs (tenant_id, distribution_id, status);

CREATE INDEX IF NOT EXISTS cmag_ecd_recipient_jobs_outbox_idx
  ON production.cmag_ecd_recipient_jobs (outbox_id)
  WHERE outbox_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS cmag_ecd_recipient_jobs_pub_idx
  ON production.cmag_ecd_recipient_jobs (tenant_id, publication_id, status);

-- ----------------------------------------------------------------------------
-- 6. Signed, Short-Lived, Revocable Secure Learning Links (Hashed Tokens)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.cmag_ecd_secure_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id TEXT NOT NULL,
  distribution_id UUID NOT NULL REFERENCES production.cmag_ecd_distributions(id) ON DELETE CASCADE,
  recipient_job_id UUID NOT NULL REFERENCES production.cmag_ecd_recipient_jobs(id) ON DELETE CASCADE,
  publication_id TEXT NOT NULL,
  publication_version INTEGER NOT NULL CHECK (publication_version >= 1),
  student_id TEXT NOT NULL,
  recipient_kind TEXT NOT NULL CHECK (recipient_kind IN ('student', 'guardian')),
  guardian_id TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT,
  access_count INTEGER NOT NULL DEFAULT 0 CHECK (access_count >= 0),
  last_accessed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS cmag_ecd_secure_links_pub_idx
  ON production.cmag_ecd_secure_links (tenant_id, publication_id, revoked_at);

-- ----------------------------------------------------------------------------
-- 7. Immutable ECD Revocation & Governance Audit Ledger
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS production.cmag_ecd_revocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('publication', 'distribution', 'recipient_job', 'secure_link')),
  publication_id TEXT NOT NULL,
  distribution_id UUID,
  actor_subject TEXT NOT NULL,
  reason TEXT NOT NULL,
  jobs_cancelled_count INTEGER NOT NULL DEFAULT 0 CHECK (jobs_cancelled_count >= 0),
  links_revoked_count INTEGER NOT NULL DEFAULT 0 CHECK (links_revoked_count >= 0),
  already_delivered_note TEXT NOT NULL DEFAULT 'Previously delivered WhatsApp messages cannot be recalled by provider.',
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS cmag_ecd_revocations_pub_idx
  ON production.cmag_ecd_revocations (tenant_id, publication_id, occurred_at DESC);

CREATE OR REPLACE FUNCTION production.prevent_cmag_ecd_revocation_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'cmag_ecd_revocations is immutable and append-only';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_cmag_ecd_revocation_mutation ON production.cmag_ecd_revocations;
CREATE TRIGGER trg_prevent_cmag_ecd_revocation_mutation
  BEFORE UPDATE OR DELETE ON production.cmag_ecd_revocations
  FOR EACH ROW
  EXECUTE FUNCTION production.prevent_cmag_ecd_revocation_mutation();

-- ----------------------------------------------------------------------------
-- 8. Forced Row-Level Security & Tenant Column Immutability on All New Tables
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  tbl text;
  pol text;
  ecd_tables text[] := ARRAY[
    'production.cmag_ecd_student_destinations',
    'production.cmag_ecd_consents',
    'production.cmag_ecd_distributions',
    'production.cmag_ecd_recipient_jobs',
    'production.cmag_ecd_secure_links',
    'production.cmag_ecd_revocations'
  ];
BEGIN
  FOREACH tbl IN ARRAY ecd_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);

    pol := replace(tbl, 'production.', '') || '_tenant_isolation';
    EXECUTE format('DROP POLICY IF EXISTS %I ON %s', pol, tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %s USING (' ||
      'production.verified_authorization_context_kind() = ''control_plane'' OR ' ||
      '(production.verified_authorization_context_kind() = ''tenant'' AND tenant_id::text = production.current_tenant_id())' ||
      ') WITH CHECK (' ||
      'production.verified_authorization_context_kind() = ''control_plane'' OR ' ||
      '(production.verified_authorization_context_kind() = ''tenant'' AND tenant_id::text = production.current_tenant_id())' ||
      ')',
      pol,
      tbl
    );

    EXECUTE format('DROP TRIGGER IF EXISTS trg_prevent_tenant_column_change ON %s', tbl);
    EXECUTE format(
      'CREATE TRIGGER trg_prevent_tenant_column_change BEFORE UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION production.prevent_tenant_column_change()',
      tbl
    );
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 9. Seed RBAC Permissions & Role Grants for Educational Content Distribution
-- ----------------------------------------------------------------------------
INSERT INTO production.permissions (code, description) VALUES
  ('messaging.ecd.distribute', 'Distribute approved F18 educational content to eligible students via CMAG WhatsApp'),
  ('messaging.ecd.monitor', 'Monitor educational content distribution status, delivery receipts, and failures'),
  ('messaging.ecd.revoke', 'Cancel scheduled educational distributions and revoke secure learning links'),
  ('messaging.ecd.consent.manage', 'Register verified student/guardian WhatsApp destinations and manage NDPA consent records')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code)
SELECT r.code, p.code
FROM production.roles r
CROSS JOIN production.permissions p
WHERE p.code IN ('messaging.ecd.distribute', 'messaging.ecd.monitor', 'messaging.ecd.revoke')
  AND r.code IN (
    'teacher', 'subject_teacher', 'department_head', 'academic_coordinator',
    'vice_principal_academic', 'principal', 'principal_administrator',
    'tenant_admin', 'proprietor'
  )
ON CONFLICT DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code)
SELECT r.code, p.code
FROM production.roles r
CROSS JOIN production.permissions p
WHERE p.code = 'messaging.ecd.consent.manage'
  AND r.code IN (
    'principal', 'principal_administrator', 'vice_principal_academic',
    'vice_principal_administration', 'tenant_admin', 'proprietor', 'administrative_assistant'
  )
ON CONFLICT DO NOTHING;

-- ----------------------------------------------------------------------------
-- 10. Seed WhatsApp Business Utility Templates for ECD (Pending Meta Approval)
-- ----------------------------------------------------------------------------
INSERT INTO control_plane.cmag_whatsapp_templates (
  template_key, provider_id, provider_template_name, category, locale,
  approval_status, body_preview, variable_schema, is_active
) VALUES
  (
    'edu_lesson_note_release',
    'meta_whatsapp',
    'edu_lesson_note_release',
    'UTILITY',
    'en',
    'pending_submission',
    'New approved lesson note for {{1}} ({{2}}): {{3}}. Summary: {{4}}. Open securely: {{5}}',
    '{"1":"subject","2":"class_grade","3":"topic_title","4":"sanitized_summary","5":"secure_link_url"}'::jsonb,
    TRUE
  ),
  (
    'edu_lesson_note_pdf',
    'meta_whatsapp',
    'edu_lesson_note_pdf',
    'UTILITY',
    'en',
    'pending_submission',
    'Approved PDF lesson note attached for {{1}} ({{2}}): {{3}} (v{{4}}).',
    '{"1":"subject","2":"class_grade","3":"topic_title","4":"publication_version"}'::jsonb,
    TRUE
  ),
  (
    'edu_lesson_note_secure_link',
    'meta_whatsapp',
    'edu_lesson_note_secure_link',
    'UTILITY',
    'en',
    'pending_submission',
    'Approved learning material for {{1}} ({{2}}): {{3}}. Access securely on Curriculum Flow before {{4}}: {{5}}',
    '{"1":"subject","2":"class_grade","3":"topic_title","4":"expiry_label","5":"secure_link_url"}'::jsonb,
    TRUE
  )
ON CONFLICT (template_key, provider_id, locale) DO NOTHING;
