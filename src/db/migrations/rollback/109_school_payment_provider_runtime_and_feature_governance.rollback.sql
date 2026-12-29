-- =============================================================================
-- Rollback for Migration 109: Durable School Payment Provider Runtime Store
-- Target Database: Central / shared platform PostgreSQL database
-- =============================================================================
-- WARNING: Dropping these tables removes durable runtime job idempotency,
-- reconciliation checkpoints, provisioning records, and operational audit logs.
-- Execute ONLY inside a governed rollback window with backup verified.
-- =============================================================================

DROP TABLE IF EXISTS school_finance.payment_runtime_audit_events;
DROP TABLE IF EXISTS school_finance.payment_runtime_checkpoints;
DROP TABLE IF EXISTS school_finance.payment_runtime_transactions;
DROP TABLE IF EXISTS school_finance.payment_runtime_locks;
DROP TABLE IF EXISTS school_finance.payment_runtime_idempotency;
DROP TABLE IF EXISTS school_finance.payment_runtime_provisioning;

DROP FUNCTION IF EXISTS school_finance.reject_payment_runtime_audit_mutation();
DROP FUNCTION IF EXISTS school_finance.prevent_payment_runtime_tenant_change();
