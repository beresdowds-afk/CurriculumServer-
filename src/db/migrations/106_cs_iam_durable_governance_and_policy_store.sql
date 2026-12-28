-- =============================================================================
-- Migration 106: CS-IAM Durable Universal Identity Governance, Policy, Custody,
--                Revocation & Redacted Audit Store
-- =============================================================================
-- STATUS: Additive, idempotent migration (NOT auto-executed against production).
-- Complements Migration 100 (`control_plane.csuid_identities`) by persisting the
-- embedded CS-IAM (Curriculum Server Universal Identity & Access Governance)
-- control-plane registries with strict FORCE Row-Level Security:
--   1. control_plane.csiam_universal_identities (opaque CSUID governance state)
--   2. control_plane.csiam_identity_domain_links (verified cross-domain links)
--   3. control_plane.csiam_identity_policies (versioned RBAC/ABAC/ReBAC PAP store)
--   4. control_plane.csiam_institutional_custodies (PIAM ownership & delegations)
--   5. control_plane.csiam_revocation_registry (emergency-deny & revoked JTIs)
--   6. control_plane.csiam_audit_events (redacted unified identity audit ledger)
--   7. control_plane.csiam_security_alerts (security alerts & anomaly records)
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS control_plane;
CREATE SCHEMA IF NOT EXISTS production;

-- 1. Universal Human Identity Governance Spine (Opaque CSUID, Personal vs Domain Separated)
CREATE TABLE IF NOT EXISTS control_plane.csiam_universal_identities (
  csuid                 TEXT PRIMARY KEY CHECK (csuid ~ '^csuid_[0-9a-f]{32}$'),
  subject_kind          TEXT NOT NULL DEFAULT 'human' CHECK (subject_kind = 'human'),
  status                TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'deactivated', 'pending_recovery')),
  assurance_level       TEXT NOT NULL DEFAULT 'registered'
    CHECK (assurance_level IN ('registered', 'contact_verified', 'identity_verified', 'authority_verified')),
  revocation_epoch      INTEGER NOT NULL DEFAULT 1 CHECK (revocation_epoch >= 1),
  personal_profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  verified_emails_json  JSONB NOT NULL DEFAULT '[]'::jsonb,
  suspended_at          TIMESTAMPTZ,
  suspension_reason     TEXT,
  deactivated_at        TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_csiam_universal_identities_status
  ON control_plane.csiam_universal_identities (status, assurance_level);

ALTER TABLE control_plane.csiam_universal_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.csiam_universal_identities FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.csiam_universal_identities FROM PUBLIC;

DROP POLICY IF EXISTS csiam_universal_identities_cp_only ON control_plane.csiam_universal_identities;
CREATE POLICY csiam_universal_identities_cp_only
  ON control_plane.csiam_universal_identities
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 2. Verified Cross-Domain Account Links (School Memberships, Teacher's Suite, Platform, Institutional Authority)
CREATE TABLE IF NOT EXISTS control_plane.csiam_identity_domain_links (
  link_id                 TEXT PRIMARY KEY,
  csuid                   TEXT NOT NULL
    REFERENCES control_plane.csiam_universal_identities (csuid) ON DELETE RESTRICT,
  domain_type             TEXT NOT NULL
    CHECK (domain_type IN ('curriculum_flow_school', 'teachers_suite', 'institutional_authority', 'platform_control_plane')),
  domain_object_id        TEXT NOT NULL,
  tenant_id               TEXT,
  school_id               TEXT,
  application_instance_id TEXT,
  role_code               TEXT,
  status                  TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'revoked')),
  verification_proof_ref  TEXT NOT NULL,
  linked_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at              TIMESTAMPTZ,
  revocation_reason       TEXT,
  CONSTRAINT uq_csiam_domain_object UNIQUE (domain_type, domain_object_id)
);

CREATE INDEX IF NOT EXISTS idx_csiam_domain_links_csuid_status
  ON control_plane.csiam_identity_domain_links (csuid, status);

CREATE INDEX IF NOT EXISTS idx_csiam_domain_links_tenant
  ON control_plane.csiam_identity_domain_links (tenant_id, domain_type, status);

ALTER TABLE control_plane.csiam_identity_domain_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.csiam_identity_domain_links FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.csiam_identity_domain_links FROM PUBLIC;

DROP POLICY IF EXISTS csiam_domain_links_cp_only ON control_plane.csiam_identity_domain_links;
CREATE POLICY csiam_domain_links_cp_only
  ON control_plane.csiam_identity_domain_links
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 3. Versioned RBAC / ABAC / ReBAC Identity Policy Store (PAP / PDP)
CREATE TABLE IF NOT EXISTS control_plane.csiam_identity_policies (
  policy_id                 TEXT PRIMARY KEY,
  version                   INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  subject_csuid             TEXT,
  domain_type               TEXT NOT NULL
    CHECK (domain_type IN ('curriculum_flow_school', 'teachers_suite', 'institutional_authority', 'platform_control_plane')),
  tenant_id                 TEXT,
  school_id                 TEXT,
  resource_type             TEXT NOT NULL,
  allowed_actions_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
  denied_actions_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
  required_assurance_level  TEXT NOT NULL
    CHECK (required_assurance_level IN ('registered', 'contact_verified', 'identity_verified', 'authority_verified')),
  require_mfa               BOOLEAN NOT NULL DEFAULT FALSE,
  require_active_membership BOOLEAN NOT NULL DEFAULT FALSE,
  require_active_entitlement BOOLEAN NOT NULL DEFAULT FALSE,
  allow_delegated_authority BOOLEAN NOT NULL DEFAULT FALSE,
  conditions_json           JSONB NOT NULL DEFAULT '{}'::jsonb,
  status                    TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'revoked', 'superseded')),
  expires_at                TIMESTAMPTZ,
  created_by                TEXT NOT NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_csiam_policies_lookup
  ON control_plane.csiam_identity_policies (status, domain_type, tenant_id, resource_type);

ALTER TABLE control_plane.csiam_identity_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.csiam_identity_policies FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.csiam_identity_policies FROM PUBLIC;

DROP POLICY IF EXISTS csiam_policies_cp_only ON control_plane.csiam_identity_policies;
CREATE POLICY csiam_policies_cp_only
  ON control_plane.csiam_identity_policies
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 4. Institutional Custody, Delegation & Audited Ownership Transfer Registry (PIAM)
CREATE TABLE IF NOT EXISTS control_plane.csiam_institutional_custodies (
  institution_id               TEXT PRIMARY KEY,
  legal_entity_name            TEXT NOT NULL,
  current_custodian_csuid      TEXT NOT NULL
    REFERENCES control_plane.csiam_universal_identities (csuid) ON DELETE RESTRICT,
  custody_status               TEXT NOT NULL DEFAULT 'claimed'
    CHECK (custody_status IN ('claimed', 'disputed', 'pending_transfer', 'pending_recovery')),
  verified_evidence_ref        TEXT NOT NULL,
  delegated_representatives_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  transfer_history_json        JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_csiam_custodies_custodian
  ON control_plane.csiam_institutional_custodies (current_custodian_csuid, custody_status);

ALTER TABLE control_plane.csiam_institutional_custodies ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.csiam_institutional_custodies FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.csiam_institutional_custodies FROM PUBLIC;

DROP POLICY IF EXISTS csiam_custodies_cp_only ON control_plane.csiam_institutional_custodies;
CREATE POLICY csiam_custodies_cp_only
  ON control_plane.csiam_institutional_custodies
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 5. Emergency-Deny & Revoked Token JTI Registry (Immediate Invalidation)
CREATE TABLE IF NOT EXISTS control_plane.csiam_revocation_registry (
  revocation_key   TEXT PRIMARY KEY,
  revocation_kind  TEXT NOT NULL CHECK (revocation_kind IN ('emergency_deny_csuid', 'revoked_token_jti')),
  target_csuid     TEXT,
  token_jti        TEXT,
  reason           TEXT NOT NULL,
  applied_by       TEXT NOT NULL,
  applied_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_csiam_revocation_kind
  ON control_plane.csiam_revocation_registry (revocation_kind, target_csuid);

ALTER TABLE control_plane.csiam_revocation_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.csiam_revocation_registry FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.csiam_revocation_registry FROM PUBLIC;

DROP POLICY IF EXISTS csiam_revocation_cp_only ON control_plane.csiam_revocation_registry;
CREATE POLICY csiam_revocation_cp_only
  ON control_plane.csiam_revocation_registry
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 6. Unified Redacted Identity Security Audit Ledger (Zero Secrets/Tokens/Passwords)
CREATE TABLE IF NOT EXISTS control_plane.csiam_audit_events (
  event_id          TEXT PRIMARY KEY,
  occurred_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  action            TEXT NOT NULL,
  actor_subject_id  TEXT,
  actor_kind        TEXT NOT NULL CHECK (actor_kind IN ('human', 'service', 'system')),
  target_csuid      TEXT,
  tenant_id         TEXT,
  resource_type     TEXT NOT NULL,
  resource_id       TEXT NOT NULL,
  outcome           TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied')),
  reason_code       TEXT NOT NULL,
  redacted_details  TEXT NOT NULL,
  correlation_id    TEXT
);

CREATE INDEX IF NOT EXISTS idx_csiam_audit_events_occurred
  ON control_plane.csiam_audit_events (occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_csiam_audit_events_target
  ON control_plane.csiam_audit_events (target_csuid, outcome);

ALTER TABLE control_plane.csiam_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.csiam_audit_events FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.csiam_audit_events FROM PUBLIC;

DROP POLICY IF EXISTS csiam_audit_events_cp_only ON control_plane.csiam_audit_events;
CREATE POLICY csiam_audit_events_cp_only
  ON control_plane.csiam_audit_events
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());

-- 7. Unified Identity Security Alerts & Anomaly Detection Store
CREATE TABLE IF NOT EXISTS control_plane.csiam_security_alerts (
  alert_id           TEXT PRIMARY KEY,
  triggered_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  alert_type         TEXT NOT NULL,
  severity           TEXT NOT NULL CHECK (severity IN ('medium', 'high', 'critical')),
  actor_subject_id   TEXT,
  target_tenant_id   TEXT,
  target_resource_id TEXT,
  summary            TEXT NOT NULL,
  occurrence_count   INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  metadata_json      JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_csiam_security_alerts_triggered
  ON control_plane.csiam_security_alerts (triggered_at DESC, severity);

ALTER TABLE control_plane.csiam_security_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_plane.csiam_security_alerts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE control_plane.csiam_security_alerts FROM PUBLIC;

DROP POLICY IF EXISTS csiam_security_alerts_cp_only ON control_plane.csiam_security_alerts;
CREATE POLICY csiam_security_alerts_cp_only
  ON control_plane.csiam_security_alerts
  FOR ALL
  USING (production.is_verified_control_plane_context())
  WITH CHECK (production.is_verified_control_plane_context());
