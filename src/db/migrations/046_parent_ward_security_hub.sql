-- Migration 046: Parent-Ward Security Hub (Independent Reusable Feature)
-- Extends Guardians/Students (009), Logistics Pickup/Gate (011), and IAM (034)
-- with verified guardian identity bindings, 9-permission anti-IDOR matrix,
-- authorized pickup delegates, and audited emergency gate releases.

CREATE OR REPLACE FUNCTION production.reject_parent_hub_immutable_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Emergency pickup release audit records are immutable.';
END;
$$;

CREATE TABLE IF NOT EXISTS production.guardian_identity_bindings (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  guardian_id UUID NOT NULL,
  user_id UUID NOT NULL,
  verification_method TEXT NOT NULL CHECK (verification_method IN ('school_admin_verified', 'otp_phone_verified', 'national_id_verified')),
  verification_status TEXT NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending', 'verified', 'revoked')),
  verified_by UUID,
  verified_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, user_id, guardian_id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, guardian_id) REFERENCES production.guardians(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES production.memberships(tenant_id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.guardian_ward_permissions (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  guardian_id UUID NOT NULL,
  student_id UUID NOT NULL,
  can_view_academics BOOLEAN NOT NULL DEFAULT true,
  can_view_attendance BOOLEAN NOT NULL DEFAULT true,
  can_view_behavior BOOLEAN NOT NULL DEFAULT true,
  can_view_medical_summary BOOLEAN NOT NULL DEFAULT false,
  can_view_finance BOOLEAN NOT NULL DEFAULT true,
  can_receive_communications BOOLEAN NOT NULL DEFAULT true,
  can_manage_consent BOOLEAN NOT NULL DEFAULT false,
  can_authorize_pickup BOOLEAN NOT NULL DEFAULT true,
  can_trigger_emergency_contact BOOLEAN NOT NULL DEFAULT true,
  relationship_status TEXT NOT NULL DEFAULT 'active' CHECK (relationship_status IN ('active', 'suspended', 'revoked')),
  valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_until TIMESTAMPTZ,
  updated_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, guardian_id, student_id),
  FOREIGN KEY (tenant_id, guardian_id) REFERENCES production.guardians(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, student_id) REFERENCES production.students(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.guardian_authorized_pickups (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  guardian_id UUID NOT NULL,
  student_id UUID NOT NULL,
  delegate_full_name TEXT NOT NULL,
  delegate_relationship TEXT NOT NULL,
  delegate_phone TEXT NOT NULL,
  id_document_type TEXT NOT NULL,
  id_document_last4 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked')),
  valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_until TIMESTAMPTZ,
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, guardian_id) REFERENCES production.guardians(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, student_id) REFERENCES production.students(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS production.pickup_emergency_releases (
  tenant_id UUID NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  student_id UUID NOT NULL,
  requested_by_name TEXT NOT NULL,
  requested_by_phone TEXT NOT NULL,
  relationship_claim TEXT NOT NULL,
  gate_officer_user_id UUID NOT NULL,
  authorizing_admin_user_id UUID NOT NULL,
  justification TEXT NOT NULL CHECK (length(trim(justification)) >= 8),
  guardian_notified_via_cmag BOOLEAN NOT NULL DEFAULT false,
  released_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, school_id) REFERENCES production.schools(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, student_id) REFERENCES production.students(tenant_id, id) ON DELETE CASCADE
);

DROP TRIGGER IF EXISTS pickup_emergency_releases_immutable ON production.pickup_emergency_releases;
CREATE TRIGGER pickup_emergency_releases_immutable
  BEFORE UPDATE OR DELETE ON production.pickup_emergency_releases
  FOR EACH ROW EXECUTE FUNCTION production.reject_parent_hub_immutable_mutation();

DO $$
DECLARE tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'production.guardian_identity_bindings',
    'production.guardian_ward_permissions',
    'production.guardian_authorized_pickups',
    'production.pickup_emergency_releases'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
       USING (tenant_id::text = production.current_tenant_id())
       WITH CHECK (tenant_id::text = production.current_tenant_id())',
      tbl
    );
  END LOOP;
END $$;

INSERT INTO production.permissions (code, description) VALUES
  ('parent_hub.wards.read', 'Read ward-scoped academic, attendance, finance, and gate security summaries as an authenticated guardian'),
  ('parent_hub.guardians.bind', 'Bind authenticated IAM user accounts to verified school guardian identities'),
  ('parent_hub.permissions.manage', 'Manage granular 9-permission ward visibility and pickup policies'),
  ('parent_hub.pickup_passes.issue', 'Issue server-signed short-lived QR and PIN pickup passes for authorized wards'),
  ('parent_hub.pickup_passes.revoke', 'Revoke active guardian pickup passes'),
  ('parent_hub.gate.verify', 'Verify and redeem guardian pickup passes atomically at school gates'),
  ('parent_hub.emergency_release.execute', 'Authorize audited emergency student release with dual verification')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  ('tenant_admin', 'parent_hub.wards.read'),
  ('tenant_admin', 'parent_hub.guardians.bind'),
  ('tenant_admin', 'parent_hub.permissions.manage'),
  ('tenant_admin', 'parent_hub.pickup_passes.issue'),
  ('principal', 'parent_hub.wards.read'),
  ('principal', 'parent_hub.guardians.bind'),
  ('principal', 'parent_hub.permissions.manage'),
  ('principal', 'parent_hub.pickup_passes.revoke'),
  ('principal', 'parent_hub.gate.verify'),
  ('principal', 'parent_hub.emergency_release.execute'),
  ('vice_principal_administration', 'parent_hub.guardians.bind'),
  ('vice_principal_administration', 'parent_hub.permissions.manage'),
  ('vice_principal_administration', 'parent_hub.emergency_release.execute'),
  ('security_officer', 'parent_hub.gate.verify'),
  ('security_officer', 'parent_hub.emergency_release.execute'),
  ('parent', 'parent_hub.wards.read'),
  ('parent', 'parent_hub.pickup_passes.issue'),
  ('parent', 'parent_hub.pickup_passes.revoke')
ON CONFLICT (role_code, permission_code) DO NOTHING;
