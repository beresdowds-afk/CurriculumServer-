-- Migration 047: Authoritative Provisioning Readiness Engine & Central Storage Services
-- Adds durable provisioning orchestration runs/steps, verifiable readiness evidence,
-- and Central Storage Services tenant entitlements, allocations, objects, and audit events.
-- Enforces FORCED Row-Level Security on every table.

CREATE OR REPLACE FUNCTION production.reject_provisioning_immutable_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Provisioning and storage audit records are immutable and cannot be updated or deleted.';
END;
$$;

-- 1. Authoritative Readiness Evidence Store
CREATE TABLE IF NOT EXISTS production.feature_readiness_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  feature_id TEXT NOT NULL,
  dimension TEXT NOT NULL CHECK (dimension IN (
    'registration', 'template', 'backend', 'database', 'security',
    'dependencies', 'storage', 'integrations', 'infrastructure',
    'acceptance', 'provisioning', 'health'
  )),
  evidence_type TEXT NOT NULL,
  test_result TEXT NOT NULL CHECK (test_result IN ('passed', 'failed', 'degraded', 'externally_blocked')),
  source_version TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('ci', 'staging', 'production', 'local')),
  revalidation_policy TEXT NOT NULL CHECK (revalidation_policy IN ('on_deploy', 'daily', 'on_config_change', 'manual_attestation')),
  summary TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  recorded_by UUID
);

CREATE INDEX IF NOT EXISTS feature_readiness_evidence_lookup_idx
  ON production.feature_readiness_evidence (feature_id, dimension, verified_at DESC);

-- 2. Durable Feature Provisioning Orchestration Runs & Steps
CREATE TABLE IF NOT EXISTS production.feature_provisioning_runs (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  school_id UUID,
  idempotency_key TEXT NOT NULL,
  requested_features TEXT[] NOT NULL,
  resolved_install_order TEXT[] NOT NULL,
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN (
    'DISCOVER', 'SELECT', 'COMPATIBILITY_CHECK', 'VALIDATE', 'PLAN', 'APPROVAL',
    'PROVISION', 'MIGRATE', 'CONFIGURE', 'VERIFY', 'ACTIVATE',
    'BLOCKED', 'FAILED', 'RETRY_PENDING', 'ROLLBACK_PENDING', 'SUSPENDED', 'DECOMMISSIONED'
  )),
  requires_human_approval BOOLEAN NOT NULL DEFAULT false,
  approval_status TEXT NOT NULL DEFAULT 'not_required'
    CHECK (approval_status IN ('not_required', 'pending', 'approved', 'rejected')),
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  failure_reason TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(steps_json) = 'array'),
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS feature_provisioning_runs_instance_idx
  ON production.feature_provisioning_runs (tenant_id, application_instance_id, created_at DESC);

-- 3. Central Storage Services — Tenant Entitlements
CREATE TABLE IF NOT EXISTS production.central_storage_entitlements (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  strategy TEXT NOT NULL CHECK (strategy IN ('google_cloud_storage', 'google_drive', 'hybrid')),
  quota_bytes BIGINT NOT NULL CHECK (quota_bytes > 0),
  used_bytes BIGINT NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  max_single_file_bytes BIGINT NOT NULL CHECK (max_single_file_bytes > 0),
  retention_days INTEGER NOT NULL DEFAULT 1825 CHECK (retention_days >= 30 AND retention_days <= 3650),
  enforce_checksum BOOLEAN NOT NULL DEFAULT true,
  enforce_malware_scan BOOLEAN NOT NULL DEFAULT true,
  allowed_consumer_modules TEXT[] NOT NULL DEFAULT ARRAY['digital_library', 'school_finance', 'school_administration', 'academic_records', 'examinations']::TEXT[],
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'decommission_pending', 'decommissioned')),
  decommission_approved_by TEXT,
  decommission_approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, application_instance_id)
);

-- 4. Central Storage Services — Isolated Allocations (Bucket / Folder & Vault Credential Reference)
CREATE TABLE IF NOT EXISTS production.central_storage_allocations (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('google_cloud_storage', 'google_drive')),
  bucket_or_folder_identifier TEXT NOT NULL,
  namespace_prefix TEXT NOT NULL,
  credential_envelope TEXT NOT NULL DEFAULT '',
  credential_version INTEGER NOT NULL DEFAULT 1 CHECK (credential_version >= 1),
  encryption_algorithm TEXT NOT NULL DEFAULT 'AES-256-GCM',
  status TEXT NOT NULL DEFAULT 'provisioned' CHECK (status IN ('provisioned', 'verified', 'suspended', 'revoked', 'decommissioned')),
  verified_at TIMESTAMPTZ,
  last_backup_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, application_instance_id, provider)
);

-- 5. Central Storage Services — Managed Objects & Checksum/Scan Registry
CREATE TABLE IF NOT EXISTS production.central_storage_objects (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  allocation_id UUID NOT NULL,
  consumer_module TEXT NOT NULL CHECK (consumer_module IN (
    'digital_library', 'school_finance', 'school_administration', 'academic_records', 'examinations'
  )),
  object_key TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  sha256_hex TEXT NOT NULL CHECK (sha256_hex ~ '^[0-9a-f]{64}$'),
  version_number INTEGER NOT NULL DEFAULT 1 CHECK (version_number >= 1),
  malware_scan_status TEXT NOT NULL DEFAULT 'pending' CHECK (malware_scan_status IN ('pending', 'clean', 'blocked')),
  malware_scanned_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'deleted')),
  uploaded_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, application_instance_id, object_key, version_number),
  FOREIGN KEY (tenant_id, allocation_id)
    REFERENCES production.central_storage_allocations(tenant_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS central_storage_objects_module_idx
  ON production.central_storage_objects (tenant_id, application_instance_id, consumer_module, status);

-- 6. Central Storage Immutable Audit Events
CREATE TABLE IF NOT EXISTS production.central_storage_audit_events (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  actor_user_id UUID,
  action TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

DROP TRIGGER IF EXISTS central_storage_audit_immutable ON production.central_storage_audit_events;
CREATE TRIGGER central_storage_audit_immutable
  BEFORE UPDATE OR DELETE ON production.central_storage_audit_events
  FOR EACH ROW EXECUTE FUNCTION production.reject_provisioning_immutable_mutation();

-- Enforce FORCED RLS on all Migration 047 tables
ALTER TABLE production.feature_readiness_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE production.feature_readiness_evidence FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS control_plane_or_read ON production.feature_readiness_evidence;
CREATE POLICY control_plane_or_read ON production.feature_readiness_evidence
  USING (production.is_verified_control_plane_context() OR production.current_tenant_id() IS NOT NULL)
  WITH CHECK (production.is_verified_control_plane_context());

DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'production.feature_provisioning_runs',
    'production.central_storage_entitlements',
    'production.central_storage_allocations',
    'production.central_storage_objects',
    'production.central_storage_audit_events'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
       USING (tenant_id::text = production.current_tenant_id() OR production.is_verified_control_plane_context())
       WITH CHECK (tenant_id::text = production.current_tenant_id() OR production.is_verified_control_plane_context())',
      tbl
    );
  END LOOP;
END $$;

INSERT INTO production.permissions (code, description) VALUES
  ('central_storage.read', 'Read central storage entitlements, allocations, quota usage, and object metadata'),
  ('central_storage.manage', 'Allocate, configure, rotate credentials, suspend, and restore tenant storage'),
  ('central_storage.objects.write', 'Upload, verify malware scans, and archive tenant storage objects'),
  ('central_storage.decommission.approve', 'Approve decommission of tenant central storage allocations')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  ('tenant_admin', 'central_storage.read'),
  ('tenant_admin', 'central_storage.manage'),
  ('tenant_admin', 'central_storage.objects.write'),
  ('proprietor', 'central_storage.read'),
  ('proprietor', 'central_storage.decommission.approve'),
  ('principal', 'central_storage.read'),
  ('principal', 'central_storage.objects.write'),
  ('ict_system_administrator', 'central_storage.read'),
  ('ict_system_administrator', 'central_storage.manage'),
  ('ict_system_administrator', 'central_storage.objects.write'),
  ('library_administrator', 'central_storage.read'),
  ('library_administrator', 'central_storage.objects.write'),
  ('bursar', 'central_storage.read'),
  ('bursar', 'central_storage.objects.write')
ON CONFLICT (role_code, permission_code) DO NOTHING;
