-- Rollback Migration 118: CSIBPR School Instance Billing & Payments Runtime
DROP TABLE IF EXISTS school_finance.csibpr_audit_events;
DROP TABLE IF EXISTS school_finance.csibpr_f20_outbox_events;
DROP TABLE IF EXISTS school_finance.csibpr_reconciliation_entries;
DROP TABLE IF EXISTS school_finance.csibpr_webhook_events;
DROP TABLE IF EXISTS school_finance.csibpr_transactions;
DROP TABLE IF EXISTS school_finance.csibpr_invoice_line_items;
DROP TABLE IF EXISTS school_finance.csibpr_invoices;
DROP FUNCTION IF EXISTS school_finance.prevent_csibpr_append_only_mutation();
