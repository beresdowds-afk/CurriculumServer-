-- Migration 077: Audit Signing Key Governance & Cloud KMS Versioned Signatures
-- Extends the central durable audit ledger (Migration 076) with:
--   1. Dedicated audit signing key registry (control_plane.central_audit_signing_keys)
--      storing key version metadata and asymmetric public keys ONLY (never private keys).
--   2. Immutable key lifecycle governance history (control_plane.central_audit_signing_key_events).
--   3. Versioned signing metadata (signing_key_version, signing_algorithm) on
--      central_audit_events and central_audit_checkpoints while preserving 100%
--      backward compatibility for historical LEGACY_HMAC_SHA256 records.
--   4. Widens signature columns to support Cloud KMS ECDSA-P256-SHA256 signatures
--      alongside historical 64-hex HMAC-SHA256 signatures.
--
-- STRICT SECURITY INVARIANTS:
--   * ZERO private key material or HMAC secrets stored in PostgreSQL.
--   * Database CHECK constraint explicitly rejects any PEM containing 'PRIVATE KEY'.
--   * Partial unique index guarantees at most one active signing key version at a time.
--   * Strictly additive; no nested BEGIN/COMMIT (managed by server/db/migrations.ts).

CREATE SCHEMA IF NOT EXISTS control_plane;

-- ---------------------------------------------------------------------------
-- 1. Audit Signing Key Governance Registry (Metadata & Public Keys ONLY)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.central_audit_signing_keys (
  key_version_id TEXT PRIMARY KEY,
  kms_crypto_key_resource TEXT,
  kms_key_version_number INTEGER CHECK (kms_key_version_number IS NULL OR kms_key_version_number >= 1),
  algorithm TEXT NOT NULL CHECK (algorithm IN (
    'CLOUD_KMS_ECDSA_P256_SHA256',
    'LOCAL_DEV_ECDSA_P256_SHA256',
    'LEGACY_HMAC_SHA256'
  )),
  lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN (
    'staged',
    'active',
    'verify_only',
    'retired',
    'revoked'
  )),
  public_key_pem TEXT CHECK (
    public_key_pem IS NULL OR (
      public_key_pem !~* 'PRIVATE KEY'
      AND public_key_pem ~ '-----BEGIN PUBLIC KEY-----'
      AND public_key_pem ~ '-----END PUBLIC KEY-----'
    )
  ),
  public_key_sha256 CHAR(64) CHECK (
    public_key_sha256 IS NULL OR public_key_sha256 ~ '^[0-9a-f]{64}$'
  ),
  signing_service_identity TEXT NOT NULL,
  activated_at TIMESTAMPTZ,
  retired_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  retirement_reason TEXT,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    algorithm <> 'CLOUD_KMS_ECDSA_P256_SHA256'
    OR (kms_crypto_key_resource IS NOT NULL AND kms_key_version_number IS NOT NULL AND public_key_pem IS NOT NULL)
  ),
  CHECK (
    algorithm <> 'LEGACY_HMAC_SHA256'
    OR public_key_pem IS NULL
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_central_audit_single_active_signing_key
  ON control_plane.central_audit_signing_keys ((1))
  WHERE lifecycle_state = 'active';

CREATE INDEX IF NOT EXISTS idx_central_audit_signing_keys_state
  ON control_plane.central_audit_signing_keys (lifecycle_state, created_at DESC);

-- ---------------------------------------------------------------------------
-- 2. Immutable Key Governance Lifecycle Audit Log
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS control_plane.central_audit_signing_key_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key_version_id TEXT NOT NULL REFERENCES control_plane.central_audit_signing_keys(key_version_id) ON DELETE RESTRICT,
  operation TEXT NOT NULL CHECK (operation IN (
    'REGISTERED',
    'ACTIVATED',
    'ROTATED_TO_VERIFY_ONLY',
    'RETIRED',
    'REVOKED',
    'UNAUTHORIZED_SIGN_REJECTED'
  )),
  previous_state TEXT,
  new_state TEXT NOT NULL,
  actor_identity TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_central_audit_signing_key_events_key
  ON control_plane.central_audit_signing_key_events (key_version_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_central_audit_signing_key_events_immutable
  ON control_plane.central_audit_signing_key_events;
CREATE TRIGGER trg_central_audit_signing_key_events_immutable
  BEFORE UPDATE OR DELETE ON control_plane.central_audit_signing_key_events
  FOR EACH ROW EXECUTE FUNCTION control_plane.reject_central_audit_mutation();

-- ---------------------------------------------------------------------------
-- 3. Extend Audit Events & Checkpoints with Key Version and Algorithm Metadata
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  con_name TEXT;
BEGIN
  -- Drop legacy fixed-64-hex CHECK constraints on signature before widening to TEXT
  FOR con_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
    WHERE n.nspname = 'control_plane'
      AND t.relname = 'central_audit_events'
      AND a.attname = 'signature'
      AND c.contype = 'c'
  LOOP
    EXECUTE format('ALTER TABLE control_plane.central_audit_events DROP CONSTRAINT IF EXISTS %I', con_name);
  END LOOP;

  FOR con_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
    WHERE n.nspname = 'control_plane'
      AND t.relname = 'central_audit_checkpoints'
      AND a.attname = 'signature'
      AND c.contype = 'c'
  LOOP
    EXECUTE format('ALTER TABLE control_plane.central_audit_checkpoints DROP CONSTRAINT IF EXISTS %I', con_name);
  END LOOP;
END $$;

ALTER TABLE control_plane.central_audit_events
  ALTER COLUMN signature TYPE TEXT USING btrim(signature);

ALTER TABLE control_plane.central_audit_events
  ADD CONSTRAINT chk_central_audit_events_signature_format
  CHECK (length(signature) BETWEEN 64 AND 512 AND signature ~ '^[A-Za-z0-9+/=_-]+$');

ALTER TABLE control_plane.central_audit_events
  ADD COLUMN IF NOT EXISTS signing_key_version TEXT NOT NULL DEFAULT 'legacy-hmac-v1',
  ADD COLUMN IF NOT EXISTS signing_algorithm TEXT NOT NULL DEFAULT 'LEGACY_HMAC_SHA256'
    CHECK (signing_algorithm IN (
      'LEGACY_HMAC_SHA256',
      'CLOUD_KMS_ECDSA_P256_SHA256',
      'LOCAL_DEV_ECDSA_P256_SHA256'
    ));

CREATE INDEX IF NOT EXISTS idx_central_audit_events_signing_key_version
  ON control_plane.central_audit_events (signing_key_version, sequence_number DESC);

ALTER TABLE control_plane.central_audit_checkpoints
  ALTER COLUMN signature TYPE TEXT USING btrim(signature);

ALTER TABLE control_plane.central_audit_checkpoints
  ADD CONSTRAINT chk_central_audit_checkpoints_signature_format
  CHECK (length(signature) BETWEEN 64 AND 512 AND signature ~ '^[A-Za-z0-9+/=_-]+$');

ALTER TABLE control_plane.central_audit_checkpoints
  ADD COLUMN IF NOT EXISTS signing_key_version TEXT NOT NULL DEFAULT 'legacy-hmac-v1',
  ADD COLUMN IF NOT EXISTS signing_algorithm TEXT NOT NULL DEFAULT 'LEGACY_HMAC_SHA256'
    CHECK (signing_algorithm IN (
      'LEGACY_HMAC_SHA256',
      'CLOUD_KMS_ECDSA_P256_SHA256',
      'LOCAL_DEV_ECDSA_P256_SHA256'
    ));

CREATE INDEX IF NOT EXISTS idx_central_audit_checkpoints_signing_key_version
  ON control_plane.central_audit_checkpoints (signing_key_version, end_sequence DESC);

-- Register canonical legacy HMAC verifier metadata entry (verify_only; NO secret material in DB)
INSERT INTO control_plane.central_audit_signing_keys (
  key_version_id,
  kms_crypto_key_resource,
  kms_key_version_number,
  algorithm,
  lifecycle_state,
  public_key_pem,
  public_key_sha256,
  signing_service_identity,
  retired_at,
  retirement_reason,
  created_by,
  updated_by
) VALUES (
  'legacy-hmac-v1',
  NULL,
  NULL,
  'LEGACY_HMAC_SHA256',
  'verify_only',
  NULL,
  NULL,
  'legacy-control-plane-hmac',
  now(),
  'Transitioned to dedicated Cloud KMS asymmetric audit signing key governance (Migration 077).',
  'migration:077_audit_signing_key_governance',
  'migration:077_audit_signing_key_governance'
)
ON CONFLICT (key_version_id) DO NOTHING;
