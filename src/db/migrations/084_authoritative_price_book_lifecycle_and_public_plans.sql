-- =============================================================================
-- Migration 084: Authoritative Price Book Lifecycle Governance & Public Plans
-- =============================================================================
-- Extends billing.price_book_versions and billing.price_book_items (Migration 069)
-- to enforce:
--   1. Full commercial approval & publication lifecycle:
--      draft -> pending_approval -> approved -> published -> superseded/archived
--      (plus pending_approval -> rejected -> draft)
--   2. Database-enforced single active published price book version atomically
--      via partial unique index on status = 'published'.
--   3. First-class 'subscription_plan' item category so public commercial tiers
--      live directly inside the Authoritative Price Book.
--   4. Explicit submission, rejection, publication, and supersession audit columns.
-- =============================================================================

ALTER TABLE billing.price_book_versions
  ADD COLUMN IF NOT EXISTS submitted_by TEXT,
  ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS rejected_by TEXT,
  ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
  ADD COLUMN IF NOT EXISTS published_by TEXT,
  ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS superseded_by_version_id UUID REFERENCES billing.price_book_versions(id),
  ADD COLUMN IF NOT EXISTS parent_version_id UUID REFERENCES billing.price_book_versions(id);

DO $$
DECLARE
  constraint_rec RECORD;
BEGIN
  FOR constraint_rec IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'billing.price_book_versions'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE billing.price_book_versions DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
  END LOOP;
END $$;

ALTER TABLE billing.price_book_versions
  ADD CONSTRAINT chk_price_book_versions_status
  CHECK (status IN ('draft', 'pending_approval', 'approved', 'published', 'rejected', 'superseded', 'archived'));

-- Enforce at most ONE active published price book version per market at any instant
CREATE UNIQUE INDEX IF NOT EXISTS ux_billing_price_book_single_published_per_market
  ON billing.price_book_versions (market_code)
  WHERE status = 'published';

CREATE INDEX IF NOT EXISTS idx_billing_price_book_versions_status_created
  ON billing.price_book_versions (status, created_at DESC);

-- Extend billing.price_book_items category check to include 'subscription_plan'
DO $$
DECLARE
  constraint_rec RECORD;
BEGIN
  FOR constraint_rec IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'billing.price_book_items'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%item_category%'
  LOOP
    EXECUTE format('ALTER TABLE billing.price_book_items DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
  END LOOP;
END $$;

ALTER TABLE billing.price_book_items
  ADD CONSTRAINT chk_price_book_items_category
  CHECK (item_category IN (
    'subscription_plan',
    'software_acquisition',
    'lease_to_own',
    'application_suite',
    'optional_feature',
    'metered_consumption',
    'communication_service',
    'domain_service',
    'vehicle_tracking',
    'infrastructure_hosting',
    'professional_service',
    'student_capacity_tier'
  ));

-- Extend billing.price_change_audit_logs action check to include rejection/supersession/promo_deleted
DO $$
DECLARE
  constraint_rec RECORD;
BEGIN
  FOR constraint_rec IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'billing.price_change_audit_logs'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%action%'
  LOOP
    EXECUTE format('ALTER TABLE billing.price_change_audit_logs DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
  END LOOP;
END $$;

ALTER TABLE billing.price_change_audit_logs
  ADD CONSTRAINT chk_price_change_audit_logs_action
  CHECK (action IN (
    'price_created',
    'price_updated',
    'price_archived',
    'version_created',
    'approval_submitted',
    'version_approved',
    'version_rejected',
    'version_published',
    'version_superseded',
    'tax_rule_updated',
    'tax_rule_approved',
    'discount_updated',
    'promo_deleted',
    'calendar_updated',
    'overage_policy_updated'
  ));
