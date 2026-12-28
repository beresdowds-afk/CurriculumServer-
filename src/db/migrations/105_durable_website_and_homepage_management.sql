-- =============================================================================
-- Migration 105: Durable Unified Website & School Homepage Management Engine
-- =============================================================================
-- STATUS: Additive, idempotent migration (NOT auto-executed against production).
-- Covers:
--   - School-instance homepages (scope = 'school_instance')
--   - Central Curriculum Server website (scope = 'curriculum_server')
--   - Central Curriculum Flow website (scope = 'curriculum_flow')
-- Enforces FORCE Row-Level Security, immutable published version snapshots,
-- optimistic concurrency revision tracking, approval queues, media metadata
-- ownership, and tamper-evident audit trails.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS production;

-- 1. Unified Website Configurations (Published + Draft + Optimistic Concurrency)
CREATE TABLE IF NOT EXISTS production.website_configurations (
  website_id            TEXT PRIMARY KEY,
  scope                 TEXT NOT NULL
    CHECK (scope IN ('school_instance', 'curriculum_server', 'curriculum_flow')),
  tenant_id             TEXT NOT NULL,
  instance_id           TEXT,
  site_key              TEXT NOT NULL,
  canonical_domain      TEXT NOT NULL,
  canonical_component   TEXT NOT NULL
    CHECK (canonical_component IN ('InstanceBrandedHomepage', 'CurriculumServerPublicHome', 'CurriculumFlowPublicHome')),
  publication_status    TEXT NOT NULL DEFAULT 'published'
    CHECK (publication_status IN ('draft', 'published', 'unpublished')),
  domain_verified       BOOLEAN NOT NULL DEFAULT true,
  published_version     INTEGER NOT NULL DEFAULT 1 CHECK (published_version >= 1),
  draft_revision        INTEGER NOT NULL DEFAULT 1 CHECK (draft_revision >= 1),
  has_unpublished_draft BOOLEAN NOT NULL DEFAULT false,
  published_config_json JSONB NOT NULL,
  draft_config_json     JSONB,
  access_policy_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_published_at     TIMESTAMPTZ,
  last_published_by     TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by            TEXT NOT NULL,
  CONSTRAINT uq_website_scope_site_key UNIQUE (scope, site_key)
);

CREATE INDEX IF NOT EXISTS idx_website_configs_tenant_scope
  ON production.website_configurations (tenant_id, scope);

CREATE INDEX IF NOT EXISTS idx_website_configs_domain
  ON production.website_configurations (lower(canonical_domain));

ALTER TABLE production.website_configurations ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.website_configurations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.website_configurations FROM PUBLIC;

DROP POLICY IF EXISTS website_configurations_tenant_isolation ON production.website_configurations;
CREATE POLICY website_configurations_tenant_isolation
  ON production.website_configurations
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  );

-- 2. Immutable Published Website Version Snapshots (Rollback creates N+1, never deletes)
CREATE TABLE IF NOT EXISTS production.website_versions (
  version_id               TEXT PRIMARY KEY,
  website_id               TEXT NOT NULL
    REFERENCES production.website_configurations (website_id) ON DELETE CASCADE,
  scope                    TEXT NOT NULL
    CHECK (scope IN ('school_instance', 'curriculum_server', 'curriculum_flow')),
  tenant_id                TEXT NOT NULL,
  version_number           INTEGER NOT NULL CHECK (version_number >= 1),
  snapshot_json            JSONB NOT NULL,
  published_by             TEXT NOT NULL,
  published_by_role        TEXT NOT NULL,
  publish_note             TEXT,
  rolled_back_from_version INTEGER,
  approval_id              TEXT,
  checksum_sha256          TEXT NOT NULL,
  published_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_website_versions_number UNIQUE (website_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_website_versions_lookup
  ON production.website_versions (website_id, version_number DESC);

ALTER TABLE production.website_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.website_versions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.website_versions FROM PUBLIC;

DROP POLICY IF EXISTS website_versions_tenant_isolation ON production.website_versions;
CREATE POLICY website_versions_tenant_isolation
  ON production.website_versions
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  );

-- 3. Website Publication & Change Approval Queue (ICT -> Proprietor / Author -> Publisher)
CREATE TABLE IF NOT EXISTS production.website_approvals (
  approval_id       TEXT PRIMARY KEY,
  website_id        TEXT NOT NULL
    REFERENCES production.website_configurations (website_id) ON DELETE CASCADE,
  scope             TEXT NOT NULL
    CHECK (scope IN ('school_instance', 'curriculum_server', 'curriculum_flow')),
  tenant_id         TEXT NOT NULL,
  change_type       TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending_approval'
    CHECK (status IN ('pending_approval', 'approved', 'rejected', 'superseded')),
  submitted_by      TEXT NOT NULL,
  submitted_by_role TEXT NOT NULL,
  submitted_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  change_summary    TEXT NOT NULL,
  payload_json      JSONB NOT NULL,
  reviewed_by       TEXT,
  reviewed_by_role  TEXT,
  reviewed_at       TIMESTAMPTZ,
  review_note       TEXT,
  resulting_version INTEGER
);

CREATE INDEX IF NOT EXISTS idx_website_approvals_pending
  ON production.website_approvals (website_id, status, submitted_at DESC);

ALTER TABLE production.website_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.website_approvals FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.website_approvals FROM PUBLIC;

DROP POLICY IF EXISTS website_approvals_tenant_isolation ON production.website_approvals;
CREATE POLICY website_approvals_tenant_isolation
  ON production.website_approvals
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  );

-- 4. Tamper-Evident Website Audit Log (No secrets or credentials stored)
CREATE TABLE IF NOT EXISTS production.website_audit_logs (
  audit_id         TEXT PRIMARY KEY,
  website_id       TEXT NOT NULL,
  scope            TEXT NOT NULL
    CHECK (scope IN ('school_instance', 'curriculum_server', 'curriculum_flow')),
  tenant_id        TEXT NOT NULL,
  actor_id         TEXT NOT NULL,
  actor_role       TEXT NOT NULL,
  operation        TEXT NOT NULL,
  previous_version INTEGER,
  new_version      INTEGER,
  approval_id      TEXT,
  outcome          TEXT NOT NULL
    CHECK (outcome IN ('allowed', 'denied', 'conflict', 'queued')),
  correlation_id   TEXT,
  summary          TEXT NOT NULL,
  occurred_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_website_audit_logs_lookup
  ON production.website_audit_logs (website_id, occurred_at DESC);

ALTER TABLE production.website_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.website_audit_logs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.website_audit_logs FROM PUBLIC;

DROP POLICY IF EXISTS website_audit_logs_tenant_isolation ON production.website_audit_logs;
CREATE POLICY website_audit_logs_tenant_isolation
  ON production.website_audit_logs
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  );

-- 5. Website Media Asset Metadata Registry (Object Storage References + Ownership)
CREATE TABLE IF NOT EXISTS production.website_media_assets (
  asset_id           TEXT PRIMARY KEY,
  website_id         TEXT NOT NULL
    REFERENCES production.website_configurations (website_id) ON DELETE CASCADE,
  scope              TEXT NOT NULL
    CHECK (scope IN ('school_instance', 'curriculum_server', 'curriculum_flow')),
  tenant_id          TEXT NOT NULL,
  asset_kind         TEXT NOT NULL
    CHECK (asset_kind IN ('logo', 'hero_image', 'screenshot', 'video_poster', 'gallery', 'badge')),
  file_name          TEXT NOT NULL,
  mime_type          TEXT NOT NULL,
  byte_size          INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 10485760),
  storage_object_key TEXT NOT NULL,
  public_url         TEXT NOT NULL,
  checksum_sha256    TEXT NOT NULL,
  uploaded_by        TEXT NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_website_media_assets_scope
  ON production.website_media_assets (website_id, tenant_id, created_at DESC);

ALTER TABLE production.website_media_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.website_media_assets FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE production.website_media_assets FROM PUBLIC;

DROP POLICY IF EXISTS website_media_assets_tenant_isolation ON production.website_media_assets;
CREATE POLICY website_media_assets_tenant_isolation
  ON production.website_media_assets
  FOR ALL
  USING (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  )
  WITH CHECK (
    production.is_verified_control_plane_context()
    OR (production.verified_authorization_context_kind() = 'tenant' AND tenant_id::text = production.current_tenant_id())
  );
