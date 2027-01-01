-- =============================================================================
-- Rollback for Migration 117: F21 Staff Salaries, Allowances & Payments Management
-- =============================================================================
-- WARNING: Dropping school_payroll destroys payroll and payslip records.
-- In production, prefer soft-deactivation (`feature_status = 'deprovisioned_retained'`)
-- to honor statutory payroll retention obligations.
-- =============================================================================

DROP SCHEMA IF EXISTS school_payroll CASCADE;

DELETE FROM production.role_permissions
WHERE permission_code LIKE 'payroll.%';

DELETE FROM production.permissions
WHERE code LIKE 'payroll.%';

DELETE FROM production.roles
WHERE code = 'school_bursar';
