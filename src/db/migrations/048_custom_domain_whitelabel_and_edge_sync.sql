-- Migration 048: Custom Domain & White-label + Hybrid Edge Synchronisation
-- Enforces FORCED Row-Level Security, global unique active custom domain binding,
-- DNS TXT ownership + TLS verification gates, cryptographic edge-node credentials,
-- idempotent offline mutation queues, conflict resolution, and tombstones.

-- 1. Custom Domain Bindings (Feature 33)
CREATE TABLE IF NOT EXISTS production.custom_domain_bindings (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  domain_name TEXT NOT NULL CHECK (domain_name = lower(domain_name) AND length(domain_name) BETWEEN 4 AND 253),
  registrar_provider TEXT NOT NULL CHECK (registrar_provider IN ('cloudflare', 'namecheap', 'google_cloud_domains', 'external_dns')),
  ownership_txt_name TEXT NOT NULL,
  ownership_txt_value TEXT NOT NULL,
  ownership_verified BOOLEAN NOT NULL DEFAULT false,
  ownership_verified_at TIMESTAMPTZ,
  dns_propagated BOOLEAN NOT NULL DEFAULT false,
  dns_checked_at TIMESTAMPTZ,
  tls_status TEXT NOT NULL DEFAULT 'pending' CHECK (tls_status IN ('pending', 'provisioning', 'active', 'failed', 'expired', 'revoked')),
  tls_issued_at TIMESTAMPTZ,
  tls_expires_at TIMESTAMPTZ,
  binding_status TEXT NOT NULL DEFAULT 'pending_verification' CHECK (binding_status IN (
    'pending_verification', 'dns_verified', 'tls_provisioning', 'verified_active', 'suspended', 'released', 'failed'
  )),
  activated_at TIMESTAMPTZ,
  suspended_reason TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  -- Domain CANNOT be marked verified_active unless BOTH ownership_verified AND dns_propagated AND tls_status = 'active'
  CHECK (
    binding_status <> 'verified_active' OR (ownership_verified = true AND dns_propagated = true AND tls_status = 'active')
  )
);

-- Prevent cross-tenant domain hijacking: only one active or pending binding per domain across the entire platform
CREATE UNIQUE INDEX IF NOT EXISTS custom_domain_bindings_global_active_idx
  ON production.custom_domain_bindings (domain_name)
  WHERE binding_status IN ('pending_verification', 'dns_verified', 'tls_provisioning', 'verified_active', 'suspended');

-- 2. Custom Domain DNS Records
CREATE TABLE IF NOT EXISTS production.custom_domain_dns_records (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  domain_binding_id UUID NOT NULL,
  record_type TEXT NOT NULL CHECK (record_type IN ('A', 'AAAA', 'CNAME', 'TXT', 'MX')),
  host_name TEXT NOT NULL,
  record_value TEXT NOT NULL,
  ttl_seconds INTEGER NOT NULL DEFAULT 300 CHECK (ttl_seconds BETWEEN 60 AND 86400),
  verified BOOLEAN NOT NULL DEFAULT false,
  last_checked_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, domain_binding_id)
    REFERENCES production.custom_domain_bindings(tenant_id, id) ON DELETE CASCADE
);

-- 3. White-label Branding Profiles
CREATE TABLE IF NOT EXISTS production.whitelabel_branding_profiles (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id UUID NOT NULL,
  portal_name TEXT NOT NULL,
  primary_color TEXT NOT NULL CHECK (primary_color ~ '^#[0-9a-fA-F]{6}$'),
  accent_color TEXT NOT NULL CHECK (accent_color ~ '^#[0-9a-fA-F]{6}$'),
  logo_storage_object_id UUID,
  favicon_storage_object_id UUID,
  sender_email_domain TEXT,
  login_welcome_copy TEXT,
  footer_copyright TEXT,
  updated_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, application_instance_id)
);

-- 4. Custom Domain Immutable Audit Events
CREATE TABLE IF NOT EXISTS production.custom_domain_audit_events (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  domain_binding_id UUID NOT NULL,
  actor_user_id UUID,
  action TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

DROP TRIGGER IF EXISTS custom_domain_audit_immutable ON production.custom_domain_audit_events;
CREATE TRIGGER custom_domain_audit_immutable
  BEFORE UPDATE OR DELETE ON production.custom_domain_audit_events
  FOR EACH ROW EXECUTE FUNCTION production.reject_provisioning_immutable_mutation();

-- 5. Hybrid Edge Synchronisation — Edge Nodes (Feature 34)
CREATE TABLE IF NOT EXISTS production.edge_sync_nodes (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  node_label TEXT NOT NULL,
  hardware_fingerprint TEXT NOT NULL,
  hmac_secret_hash TEXT NOT NULL,
  credential_version INTEGER NOT NULL DEFAULT 1 CHECK (credential_version >= 1),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked')),
  last_sync_at TIMESTAMPTZ,
  last_sequence_ack BIGINT NOT NULL DEFAULT 0 CHECK (last_sequence_ack >= 0),
  registered_by UUID,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, application_instance_id, hardware_fingerprint)
);

-- 6. Hybrid Edge Synchronisation — Durable Idempotent Offline Mutation Queue
CREATE TABLE IF NOT EXISTS production.edge_sync_mutations (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  edge_node_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete_tombstone')),
  base_version INTEGER NOT NULL CHECK (base_version >= 0),
  applied_version INTEGER NOT NULL CHECK (applied_version >= 1),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  status TEXT NOT NULL CHECK (status IN ('applied', 'conflict', 'rejected')),
  server_sequence BIGINT GENERATED ALWAYS AS IDENTITY,
  client_timestamp TIMESTAMPTZ NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, edge_node_id, idempotency_key),
  FOREIGN KEY (tenant_id, edge_node_id)
    REFERENCES production.edge_sync_nodes(tenant_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS edge_sync_mutations_pull_idx
  ON production.edge_sync_mutations (tenant_id, application_instance_id, server_sequence ASC);

-- 7. Hybrid Edge Synchronisation — Conflicts
CREATE TABLE IF NOT EXISTS production.edge_sync_conflicts (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  application_instance_id UUID NOT NULL,
  edge_node_id UUID NOT NULL,
  mutation_id UUID NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  expected_base_version INTEGER NOT NULL,
  actual_server_version INTEGER NOT NULL,
  edge_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  server_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  resolution_status TEXT NOT NULL DEFAULT 'open' CHECK (resolution_status IN ('open', 'resolved_server_wins', 'resolved_edge_wins', 'resolved_merged')),
  resolved_by UUID,
  resolved_at TIMESTAMPTZ,
  resolution_notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, mutation_id)
    REFERENCES production.edge_sync_mutations(tenant_id, id) ON DELETE CASCADE
);

-- 8. Hybrid Edge Synchronisation — Checkpoints
CREATE TABLE IF NOT EXISTS production.edge_sync_checkpoints (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  edge_node_id UUID NOT NULL,
  application_instance_id UUID NOT NULL,
  last_pulled_sequence BIGINT NOT NULL DEFAULT 0 CHECK (last_pulled_sequence >= 0),
  last_pushed_sequence BIGINT NOT NULL DEFAULT 0 CHECK (last_pushed_sequence >= 0),
  sync_mode TEXT NOT NULL DEFAULT 'incremental' CHECK (sync_mode IN ('initial', 'incremental', 'batch')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, edge_node_id),
  FOREIGN KEY (tenant_id, edge_node_id)
    REFERENCES production.edge_sync_nodes(tenant_id, id) ON DELETE CASCADE
);

-- 9. Hybrid Edge Synchronisation — Immutable Audit Events
CREATE TABLE IF NOT EXISTS production.edge_sync_audit_events (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  edge_node_id UUID,
  actor_user_id UUID,
  action TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

DROP TRIGGER IF EXISTS edge_sync_audit_immutable ON production.edge_sync_audit_events;
CREATE TRIGGER edge_sync_audit_immutable
  BEFORE UPDATE OR DELETE ON production.edge_sync_audit_events
  FOR EACH ROW EXECUTE FUNCTION production.reject_provisioning_immutable_mutation();

-- Enforce FORCED RLS on all Migration 048 tables
DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'production.custom_domain_bindings',
    'production.custom_domain_dns_records',
    'production.whitelabel_branding_profiles',
    'production.custom_domain_audit_events',
    'production.edge_sync_nodes',
    'production.edge_sync_mutations',
    'production.edge_sync_conflicts',
    'production.edge_sync_checkpoints',
    'production.edge_sync_audit_events'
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
  ('domains.read', 'Read custom domain bindings, DNS verification status, and TLS status'),
  ('domains.manage', 'Create, verify DNS, activate, suspend, and release custom domains'),
  ('whitelabel.manage', 'Manage school white-label branding profiles'),
  ('edge_sync.read', 'Inspect edge sync nodes, checkpoints, and sync telemetry'),
  ('edge_sync.nodes.manage', 'Register, rotate credentials, suspend, and revoke school edge sync nodes'),
  ('edge_sync.sync.execute', 'Execute authenticated offline mutation push and incremental pull operations'),
  ('edge_sync.conflicts.resolve', 'Inspect and resolve edge synchronization version conflicts')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  ('tenant_admin', 'domains.read'),
  ('tenant_admin', 'domains.manage'),
  ('tenant_admin', 'whitelabel.manage'),
  ('tenant_admin', 'edge_sync.read'),
  ('tenant_admin', 'edge_sync.nodes.manage'),
  ('tenant_admin', 'edge_sync.sync.execute'),
  ('tenant_admin', 'edge_sync.conflicts.resolve'),
  ('ict_system_administrator', 'domains.read'),
  ('ict_system_administrator', 'domains.manage'),
  ('ict_system_administrator', 'whitelabel.manage'),
  ('ict_system_administrator', 'edge_sync.read'),
  ('ict_system_administrator', 'edge_sync.nodes.manage'),
  ('ict_system_administrator', 'edge_sync.sync.execute'),
  ('ict_system_administrator', 'edge_sync.conflicts.resolve'),
  ('principal', 'domains.read'),
  ('principal', 'whitelabel.manage'),
  ('principal', 'edge_sync.read')
ON CONFLICT (role_code, permission_code) DO NOTHING;
