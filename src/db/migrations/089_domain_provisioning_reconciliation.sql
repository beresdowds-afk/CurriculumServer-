-- Migration 089: Domain Provisioning Reconciliation, Nigerian Registrar Support & Tamper-Evident Verification Evidence
--
-- Forward-only, additive, Supabase-compatible PostgreSQL migration.
-- Preserves all historical rows in production.custom_domain_bindings,
-- production.custom_domain_dns_records, production.custom_domain_audit_events,
-- and control_plane.cs_iime_tenant_workload_routes.
--
-- IMPORTANT: Static validation ONLY in repository work. Do NOT execute directly
-- against live production without explicit release governance approval.
--
-- ROLLBACK STRATEGY (Manual Operator Reference — Non-Destructive):
--   DROP VIEW IF EXISTS control_plane.authoritative_domain_routes;
--   ALTER TABLE production.custom_domain_dns_records
--     DROP COLUMN IF EXISTS execution_state,
--     DROP COLUMN IF EXISTS workflow_owned,
--     DROP COLUMN IF EXISTS provider_operation_id,
--     DROP COLUMN IF EXISTS provider_record_id;
--   ALTER TABLE production.custom_domain_bindings
--     DROP COLUMN IF EXISTS certificate_renewal_checked_at,
--     DROP COLUMN IF EXISTS certificate_renewal_status,
--     DROP COLUMN IF EXISTS reclaim_eligible_after,
--     DROP COLUMN IF EXISTS released_at,
--     DROP COLUMN IF EXISTS suspended_at,
--     DROP COLUMN IF EXISTS suspended_by,
--     DROP COLUMN IF EXISTS https_health_verified,
--     DROP COLUMN IF EXISTS destination_verified,
--     DROP COLUMN IF EXISTS last_verified_by,
--     DROP COLUMN IF EXISTS verification_evidence_hash,
--     DROP COLUMN IF EXISTS verification_evidence,
--     DROP COLUMN IF EXISTS school_id,
--     DROP COLUMN IF EXISTS placement_id;

-- 1. Expand registrar_provider CHECK constraint to support GO54 (WhoGoHost) and fail-closed Go45
ALTER TABLE production.custom_domain_bindings
  DROP CONSTRAINT IF EXISTS custom_domain_bindings_registrar_provider_check;

ALTER TABLE production.custom_domain_bindings
  ADD CONSTRAINT custom_domain_bindings_registrar_provider_check
  CHECK (registrar_provider IN (
    'go54',
    'go45',
    'cloudflare',
    'namecheap',
    'google_cloud_domains',
    'external_dns'
  ));

-- 2. Add placement linkage, tamper-evident verification evidence, suspension/release governance & cert renewal columns
ALTER TABLE production.custom_domain_bindings
  ADD COLUMN IF NOT EXISTS placement_id UUID NULL,
  ADD COLUMN IF NOT EXISTS school_id UUID NULL,
  ADD COLUMN IF NOT EXISTS verification_evidence JSONB NULL,
  ADD COLUMN IF NOT EXISTS verification_evidence_hash TEXT NULL,
  ADD COLUMN IF NOT EXISTS last_verified_by TEXT NULL,
  ADD COLUMN IF NOT EXISTS destination_verified BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS https_health_verified BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS suspended_by UUID NULL,
  ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS reclaim_eligible_after TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS certificate_renewal_status TEXT NOT NULL DEFAULT 'none'
    CHECK (certificate_renewal_status IN ('none', 'due', 'renewing', 'renewed', 'failed')),
  ADD COLUMN IF NOT EXISTS certificate_renewal_checked_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS idx_custom_domain_bindings_placement
  ON production.custom_domain_bindings (tenant_id, placement_id)
  WHERE placement_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_custom_domain_bindings_tls_expiry
  ON production.custom_domain_bindings (tls_expires_at)
  WHERE binding_status = 'verified_active' AND tls_status = 'active';

-- 3. Add DNS provider execution tracking & workflow ownership flag to custom_domain_dns_records
ALTER TABLE production.custom_domain_dns_records
  ADD COLUMN IF NOT EXISTS provider_record_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS provider_operation_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS workflow_owned BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS execution_state TEXT NOT NULL DEFAULT 'not_started'
    CHECK (execution_state IN (
      'not_started',
      'executed',
      'manual_dns_required',
      'conflict_blocked',
      'provider_unavailable',
      'failed'
    ));

-- 4. Authoritative Reconciled Domain Routing View
--    Combines control_plane.cs_iime_tenant_workload_routes, control_plane.cs_iime_workload_placements,
--    and production.custom_domain_bindings into a single unambiguous routing decision model with
--    explicit conflict detection.
CREATE OR REPLACE VIEW control_plane.authoritative_domain_routes AS
SELECT
  lower(r.hostname) AS hostname,
  r.route_type,
  r.tenant_id,
  COALESCE(r.school_id, d.school_id) AS school_id,
  r.application_instance_id,
  r.placement_id,
  p.infrastructure_architecture AS effective_deployment_model,
  r.target_service_name AS effective_target_service_name,
  r.target_service_url AS effective_target_service_url,
  r.target_project_id,
  r.verification_status,
  r.tls_status,
  r.active AS route_active,
  p.status AS placement_status,
  d.binding_status,
  d.ownership_verified,
  d.destination_verified,
  d.https_health_verified,
  d.tls_expires_at,
  d.verification_evidence_hash,
  (
    p.tenant_id <> r.tenant_id
    OR p.application_instance_id <> r.application_instance_id
    OR (d.tenant_id IS NOT NULL AND d.tenant_id <> r.tenant_id)
    OR (d.application_instance_id IS NOT NULL AND d.application_instance_id <> r.application_instance_id)
  ) AS routing_conflict_detected,
  GREATEST(r.updated_at, p.updated_at, COALESCE(d.updated_at, r.updated_at)) AS updated_at
FROM control_plane.cs_iime_tenant_workload_routes r
JOIN control_plane.cs_iime_workload_placements p
  ON p.placement_id = r.placement_id
LEFT JOIN production.custom_domain_bindings d
  ON lower(d.domain_name) = lower(r.hostname)
 AND d.binding_status <> 'released';
