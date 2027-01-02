-- Non-destructive operator rollback reference for Migration 119
-- Preserves all historical rows in custom_domain_bindings, custom_domain_dns_records,
-- and custom_domain_job_checkpoints.
--
-- Note: Reverting RLS policy to Migration 110's raw-GUC predicate is NOT recommended
-- for production security; keep verified authorization helpers active.

ALTER TABLE production.custom_domain_dns_records
  DROP CONSTRAINT IF EXISTS custom_domain_dns_records_record_lifecycle_state_check;

ALTER TABLE production.custom_domain_dns_records
  DROP COLUMN IF EXISTS record_lifecycle_state;

ALTER TABLE production.custom_domain_bindings
  DROP COLUMN IF EXISTS placement_ref_id,
  DROP COLUMN IF EXISTS suspended_by_actor_id;
