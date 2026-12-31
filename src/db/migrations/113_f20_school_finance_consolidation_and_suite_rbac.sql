-- =============================================================================
-- Migration 113: F20 School Finance Consolidation, Unified GL Integrity,
-- Legacy F11 Retirement Audit & Four-Suite RBAC Permissions
-- =============================================================================
-- Strictly additive, forward-only migration (PostgreSQL 17 compatible).
-- Preserves all historical school_finance.ledger_journals / ledger_entries,
-- student_invoices, official_receipts, fee_policies, and journal_entries rows.
-- =============================================================================

-- 1. Enforce database-level duplicate General Ledger posting prevention for
--    subledger-to-GL consolidations and sourced entries.
CREATE UNIQUE INDEX IF NOT EXISTS ux_school_finance_gl_source_ref
  ON school_finance.journal_entries (tenant_id, school_id, source_type, source_reference_id)
  WHERE source_reference_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_school_finance_student_invoices_student
  ON school_finance.student_invoices (tenant_id, school_id, student_id, issued_at DESC);

CREATE INDEX IF NOT EXISTS ix_school_finance_official_receipts_student
  ON school_finance.official_receipts (tenant_id, school_id, student_id, issued_at DESC);

-- 2. Durable tenant-scoped audit trail for controlled legacy F11 -> F20 migrations
--    (never deletes or mutates historical financial ledger records).
CREATE TABLE IF NOT EXISTS school_finance.f11_to_f20_migration_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  application_instance_id uuid NOT NULL,
  school_id uuid,
  migrated_from_legacy_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
  canonical_feature_id text NOT NULL DEFAULT 'school_finance'
    CHECK (canonical_feature_id = 'school_finance'),
  canonical_feature_code text NOT NULL DEFAULT 'F20'
    CHECK (canonical_feature_code = 'F20'),
  canonical_template_id text NOT NULL DEFAULT 'school-finance-v1'
    CHECK (canonical_template_id = 'school-finance-v1'),
  canonical_template_version text NOT NULL DEFAULT '2.1.0',
  preserved_bursary_multi_split boolean NOT NULL DEFAULT false,
  preserved_payment_runtime_bindings integer NOT NULL DEFAULT 0 CHECK (preserved_payment_runtime_bindings >= 0),
  preserved_subledger_journals integer NOT NULL DEFAULT 0 CHECK (preserved_subledger_journals >= 0),
  preserved_gl_journals integer NOT NULL DEFAULT 0 CHECK (preserved_gl_journals >= 0),
  migrated_by uuid,
  migrated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_f11_to_f20_migration_audit_tenant_instance
  ON school_finance.f11_to_f20_migration_audit (tenant_id, application_instance_id, migrated_at DESC);

ALTER TABLE school_finance.f11_to_f20_migration_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_finance.f11_to_f20_migration_audit FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS f11_to_f20_migration_audit_tenant_isolation ON school_finance.f11_to_f20_migration_audit;
CREATE POLICY f11_to_f20_migration_audit_tenant_isolation
  ON school_finance.f11_to_f20_migration_audit
  FOR ALL
  USING (production.is_verified_tenant_context(tenant_id))
  WITH CHECK (production.is_verified_tenant_context(tenant_id));

REVOKE ALL ON school_finance.f11_to_f20_migration_audit FROM PUBLIC;

-- 3. Seed canonical F20 Suite RBAC permissions (Management & Operations,
--    Student Self-Finance, and Guardian Ward-Finance) into production.permissions.
INSERT INTO production.permissions (code, description) VALUES
  ('school_finance.management.overview.read', 'Read school-level F20 financial oversight dashboard, KPIs, and financial statements'),
  ('school_finance.student.self.read', 'Read own student fee obligations, invoices, balances, payment status, and official receipts'),
  ('school_finance.guardian.ward.read', 'Read verified linked wards fee obligations, invoices, balances, payment history, receipts, and refund status'),
  ('school_finance.guardian.ward.pay', 'Initiate fee payments for verified linked wards through school-authorized payment channels')
ON CONFLICT (code) DO NOTHING;

-- 4. Map F20 Suite permissions strictly to authorized school roles.
--    Note: Students NEVER receive management or guardian permissions;
--    Guardians NEVER receive administration or unlinked student permissions.
INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  ('tenant_admin', 'school_finance.management.overview.read'),
  ('school_admin', 'school_finance.management.overview.read'),
  ('proprietor', 'school_finance.management.overview.read'),
  ('principal', 'school_finance.management.overview.read'),
  ('bursar', 'school_finance.management.overview.read'),
  ('accountant', 'school_finance.management.overview.read'),
  ('finance_officer', 'school_finance.management.overview.read'),
  ('student', 'school_finance.student.self.read'),
  ('parent', 'school_finance.guardian.ward.read'),
  ('parent', 'school_finance.guardian.ward.pay'),
  ('guardian', 'school_finance.guardian.ward.read'),
  ('guardian', 'school_finance.guardian.ward.pay')
ON CONFLICT (role_code, permission_code) DO NOTHING;
