-- Rollback for Migration 116: TRCN Dual-Route Durable Verification Completion
DROP TABLE IF EXISTS control_plane.trcn_webhook_events;
DROP INDEX IF EXISTS control_plane.idx_trcn_verification_evidence_pending_review;
DROP INDEX IF EXISTS control_plane.uq_trcn_verification_evidence_idempotency_key;
DROP INDEX IF EXISTS control_plane.uq_trcn_verification_evidence_reg_num;
DROP INDEX IF EXISTS control_plane.uq_trcn_verification_evidence_csuid;
DROP INDEX IF EXISTS control_plane.uq_teacher_trcn_verifications_csuid;

ALTER TABLE control_plane.trcn_verification_evidence
  DROP COLUMN IF EXISTS version,
  DROP COLUMN IF EXISTS last_event_at,
  DROP COLUMN IF EXISTS temporarily_unavailable,
  DROP COLUMN IF EXISTS reviewer_correlation_id,
  DROP COLUMN IF EXISTS register_check_reference,
  DROP COLUMN IF EXISTS reviewer_actor_id,
  DROP COLUMN IF EXISTS partner_attestation_signed,
  DROP COLUMN IF EXISTS idempotency_key;

ALTER TABLE control_plane.trcn_verification_evidence
  DROP CONSTRAINT IF EXISTS trcn_verification_evidence_verification_route_check;

ALTER TABLE control_plane.trcn_verification_evidence
  ADD CONSTRAINT trcn_verification_evidence_verification_route_check
  CHECK (verification_route IN ('interim_manual_register', 'official_trcn_partner_api'));
