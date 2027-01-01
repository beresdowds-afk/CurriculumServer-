-- =============================================================================
-- Migration 117: F21 — Staff Salaries, Allowances & Payments Management
-- =============================================================================
-- Strictly additive, forward-only migration (PostgreSQL 17 & Supabase compatible).
-- Standalone school database safe: depends only on baseline tenant/IAM/admin
-- migrations (005, 008, 009, 052) and never forces F3 HR or F20 Finance to be
-- co-provisioned in order to install F21.
--
-- Security & Financial Integrity Invariants:
--   1. Dedicated schema `school_payroll` with ENABLE + FORCE ROW LEVEL SECURITY
--      and REVOKE ALL FROM PUBLIC on every table.
--   2. Every tenant-owned table enforces verified tenant context isolation via
--      `production.is_verified_tenant_context(tenant_id)` and prevents tenant_id
--      reassignment via `production.prevent_tenant_column_change()`.
--   3. Finalized payroll batches and line items are immutable at the database
--      layer via BEFORE UPDATE OR DELETE triggers.
--   4. Salary history, payroll approval decisions, and payroll audit logs are
--      strictly append-only (UPDATE/DELETE rejected by DB trigger).
--   5. ZERO raw PSP credentials, API keys, webhook secrets, or encryption keys
--      are stored in `school_payroll.*` (all PSP credentials remain in SCME).
--   6. Idempotency keys and duplicate-disbursement partial unique indexes guard
--      against double payment across retries and concurrent requests.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS school_payroll;

-- -----------------------------------------------------------------------------
-- 1. Governance & Payroll Configuration (Modes A, B, C + Tax/Pension Rules)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS school_payroll.governance_configs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  application_instance_id uuid NOT NULL,
  feature_status text NOT NULL DEFAULT 'active'
    CHECK (feature_status IN ('active', 'deactivated', 'deprovisioned_retained')),
  governance_mode text NOT NULL DEFAULT 'bursar_proprietor'
    CHECK (governance_mode IN ('bursar_proprietor', 'bursar_principal', 'principal_only')),
  finalizing_authority_role text NOT NULL DEFAULT 'proprietor'
    CHECK (finalizing_authority_role IN ('proprietor', 'principal')),
  bursar_required boolean NOT NULL DEFAULT true,
  default_psp_provider text
    CHECK (default_psp_provider IS NULL OR default_psp_provider IN ('paystack', 'flutterwave', 'opay', 'interswitch')),
  currency_code text NOT NULL DEFAULT 'NGN'
    CHECK (char_length(currency_code) = 3),
  default_pay_frequency text NOT NULL DEFAULT 'monthly'
    CHECK (default_pay_frequency IN ('monthly', 'biweekly', 'weekly', 'termly', 'custom')),
  tax_jurisdiction text NOT NULL DEFAULT 'NG_PITA'
    CHECK (char_length(tax_jurisdiction) BETWEEN 2 AND 32),
  paye_enabled boolean NOT NULL DEFAULT true,
  paye_rules_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  pension_enabled boolean NOT NULL DEFAULT true,
  pension_employee_rate_bps integer NOT NULL DEFAULT 800
    CHECK (pension_employee_rate_bps BETWEEN 0 AND 5000),
  pension_employer_rate_bps integer NOT NULL DEFAULT 1000
    CHECK (pension_employer_rate_bps BETWEEN 0 AND 5000),
  f20_auto_post_enabled boolean NOT NULL DEFAULT true,
  retention_policy_years integer NOT NULL DEFAULT 7
    CHECK (retention_policy_years BETWEEN 1 AND 25),
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_school_payroll_governance_school UNIQUE (tenant_id, school_id),
  CONSTRAINT chk_governance_mode_authority CHECK (
    (governance_mode = 'bursar_proprietor' AND finalizing_authority_role = 'proprietor' AND bursar_required = true)
    OR (governance_mode = 'bursar_principal' AND finalizing_authority_role = 'principal' AND bursar_required = true)
    OR (governance_mode = 'principal_only' AND finalizing_authority_role = 'principal' AND bursar_required = false)
  )
);

-- -----------------------------------------------------------------------------
-- 2. Salary Grades / Bands
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS school_payroll.salary_grades (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  staff_category text NOT NULL DEFAULT 'teaching'
    CHECK (staff_category IN ('teaching', 'non_teaching', 'leadership', 'contract', 'support')),
  min_basic_minor bigint NOT NULL CHECK (min_basic_minor >= 0),
  max_basic_minor bigint NOT NULL CHECK (max_basic_minor >= min_basic_minor),
  default_basic_minor bigint NOT NULL CHECK (default_basic_minor BETWEEN min_basic_minor AND max_basic_minor),
  currency_code text NOT NULL DEFAULT 'NGN',
  active boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_school_payroll_grade_code UNIQUE (tenant_id, school_id, code)
);

-- -----------------------------------------------------------------------------
-- 3. Staff Payroll Profiles (References Authoritative HR Employee Master)
--    Does NOT duplicate HR master record; stores payroll-specific attributes.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS school_payroll.employee_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  hr_employee_id uuid NOT NULL,
  user_id uuid,
  csuid text,
  staff_number text NOT NULL,
  display_name_cache text NOT NULL,
  staff_category text NOT NULL DEFAULT 'teaching'
    CHECK (staff_category IN ('teaching', 'non_teaching', 'leadership', 'contract', 'support')),
  employment_status text NOT NULL DEFAULT 'active'
    CHECK (employment_status IN ('active', 'newly_appointed', 'suspended', 'inactive', 'terminated')),
  payroll_eligible boolean NOT NULL DEFAULT true,
  salary_grade_id uuid REFERENCES school_payroll.salary_grades(id) ON DELETE SET NULL,
  compensation_type text NOT NULL DEFAULT 'salaried'
    CHECK (compensation_type IN ('salaried', 'contractual', 'stipend')),
  basic_salary_minor bigint NOT NULL DEFAULT 0 CHECK (basic_salary_minor >= 0),
  pay_frequency text NOT NULL DEFAULT 'monthly'
    CHECK (pay_frequency IN ('monthly', 'biweekly', 'weekly', 'termly', 'custom')),
  effective_from date NOT NULL DEFAULT CURRENT_DATE,
  paye_exempt boolean NOT NULL DEFAULT false,
  pension_enrolled boolean NOT NULL DEFAULT true,
  pension_pin text,
  tax_id_number text,
  bank_code text,
  bank_name text,
  account_name text,
  account_number_masked text,
  account_number_ciphertext text,
  psp_recipient_refs_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_school_payroll_hr_employee UNIQUE (tenant_id, school_id, hr_employee_id)
);

CREATE INDEX IF NOT EXISTS ix_school_payroll_profiles_csuid
  ON school_payroll.employee_profiles (tenant_id, csuid)
  WHERE csuid IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_school_payroll_profiles_school_status
  ON school_payroll.employee_profiles (tenant_id, school_id, employment_status, payroll_eligible);

-- -----------------------------------------------------------------------------
-- 4. Immutable Salary History & Retroactive Adjustments
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS school_payroll.salary_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  employee_profile_id uuid NOT NULL REFERENCES school_payroll.employee_profiles(id) ON DELETE RESTRICT,
  previous_basic_minor bigint NOT NULL CHECK (previous_basic_minor >= 0),
  new_basic_minor bigint NOT NULL CHECK (new_basic_minor >= 0),
  change_type text NOT NULL
    CHECK (change_type IN ('initial', 'increment', 'adjustment', 'grade_change', 'retroactive_adjustment', 'contract_renewal')),
  effective_date date NOT NULL,
  retroactive_adjustment_minor bigint NOT NULL DEFAULT 0,
  reason text NOT NULL,
  changed_by uuid NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_school_payroll_salary_history_emp
  ON school_payroll.salary_history (tenant_id, school_id, employee_profile_id, effective_date DESC);

-- -----------------------------------------------------------------------------
-- 5. Allowance Categories & Employee Allowances
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS school_payroll.allowance_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  category_kind text NOT NULL
    CHECK (category_kind IN ('housing', 'transport', 'responsibility', 'teaching', 'special_duty', 'overtime', 'bonus', 'performance', 'custom')),
  taxable boolean NOT NULL DEFAULT true,
  pensionable boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_school_payroll_allowance_cat UNIQUE (tenant_id, school_id, code)
);

CREATE TABLE IF NOT EXISTS school_payroll.employee_allowances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  employee_profile_id uuid NOT NULL REFERENCES school_payroll.employee_profiles(id) ON DELETE RESTRICT,
  category_id uuid REFERENCES school_payroll.allowance_categories(id) ON DELETE SET NULL,
  category_code text NOT NULL,
  label text NOT NULL,
  recurrence text NOT NULL DEFAULT 'recurring'
    CHECK (recurrence IN ('recurring', 'one_time')),
  calculation_mode text NOT NULL DEFAULT 'fixed'
    CHECK (calculation_mode IN ('fixed', 'percentage_of_basic')),
  amount_minor bigint NOT NULL DEFAULT 0 CHECK (amount_minor >= 0),
  percentage_bps integer NOT NULL DEFAULT 0 CHECK (percentage_bps BETWEEN 0 AND 10000),
  taxable boolean NOT NULL DEFAULT true,
  pensionable boolean NOT NULL DEFAULT false,
  effective_from date NOT NULL DEFAULT CURRENT_DATE,
  effective_to date,
  applies_to_period text,
  active boolean NOT NULL DEFAULT true,
  authorized_by uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_school_payroll_emp_allowances_emp
  ON school_payroll.employee_allowances (tenant_id, school_id, employee_profile_id, active);

-- -----------------------------------------------------------------------------
-- 6. Deduction Categories & Employee Deductions (Employee vs Employer Separate)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS school_payroll.deduction_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  deduction_kind text NOT NULL
    CHECK (deduction_kind IN ('statutory_tax', 'statutory_pension_employee', 'statutory_pension_employer', 'statutory_other', 'voluntary', 'loan_repayment', 'salary_advance', 'approved_adjustment')),
  borne_by text NOT NULL DEFAULT 'employee'
    CHECK (borne_by IN ('employee', 'employer')),
  active boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_school_payroll_deduction_cat UNIQUE (tenant_id, school_id, code)
);

CREATE TABLE IF NOT EXISTS school_payroll.employee_deductions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  employee_profile_id uuid NOT NULL REFERENCES school_payroll.employee_profiles(id) ON DELETE RESTRICT,
  category_id uuid REFERENCES school_payroll.deduction_categories(id) ON DELETE SET NULL,
  category_code text NOT NULL,
  label text NOT NULL,
  deduction_kind text NOT NULL DEFAULT 'voluntary'
    CHECK (deduction_kind IN ('statutory_tax', 'statutory_pension_employee', 'statutory_pension_employer', 'statutory_other', 'voluntary', 'loan_repayment', 'salary_advance', 'approved_adjustment')),
  borne_by text NOT NULL DEFAULT 'employee'
    CHECK (borne_by IN ('employee', 'employer')),
  recurrence text NOT NULL DEFAULT 'recurring'
    CHECK (recurrence IN ('recurring', 'one_time')),
  calculation_mode text NOT NULL DEFAULT 'fixed'
    CHECK (calculation_mode IN ('fixed', 'percentage_of_basic', 'percentage_of_gross')),
  amount_minor bigint NOT NULL DEFAULT 0 CHECK (amount_minor >= 0),
  percentage_bps integer NOT NULL DEFAULT 0 CHECK (percentage_bps BETWEEN 0 AND 10000),
  remaining_balance_minor bigint CHECK (remaining_balance_minor IS NULL OR remaining_balance_minor >= 0),
  effective_from date NOT NULL DEFAULT CURRENT_DATE,
  effective_to date,
  applies_to_period text,
  active boolean NOT NULL DEFAULT true,
  approved_by uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_school_payroll_emp_deductions_emp
  ON school_payroll.employee_deductions (tenant_id, school_id, employee_profile_id, active);

-- -----------------------------------------------------------------------------
-- 7. Payroll Periods & Payroll Batches (Workflow State Machine)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS school_payroll.payroll_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  period_code text NOT NULL,
  label text NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL CHECK (period_end >= period_start),
  pay_date date NOT NULL,
  pay_frequency text NOT NULL DEFAULT 'monthly'
    CHECK (pay_frequency IN ('monthly', 'biweekly', 'weekly', 'termly', 'custom')),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'closed')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_school_payroll_period_code UNIQUE (tenant_id, school_id, period_code)
);

CREATE TABLE IF NOT EXISTS school_payroll.payroll_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  application_instance_id uuid NOT NULL,
  period_id uuid REFERENCES school_payroll.payroll_periods(id) ON DELETE RESTRICT,
  period_code text NOT NULL,
  batch_number text NOT NULL,
  title text NOT NULL,
  currency_code text NOT NULL DEFAULT 'NGN',
  governance_mode_snapshot text NOT NULL
    CHECK (governance_mode_snapshot IN ('bursar_proprietor', 'bursar_principal', 'principal_only')),
  finalizing_authority_role_snapshot text NOT NULL
    CHECK (finalizing_authority_role_snapshot IN ('proprietor', 'principal')),
  status text NOT NULL DEFAULT 'DRAFT'
    CHECK (status IN (
      'DRAFT',
      'CALCULATED',
      'REVIEWED',
      'SUBMITTED',
      'AWAITING_FINAL_AUTHORIZATION',
      'APPROVED',
      'REJECTED',
      'FINALIZED',
      'PAYMENT_AUTHORIZED',
      'PAYMENT_INITIATED',
      'PROCESSING',
      'PAID',
      'PARTIALLY_PAID',
      'FAILED',
      'RECONCILIATION_REQUIRED'
    )),
  is_supplementary boolean NOT NULL DEFAULT false,
  adjusts_batch_id uuid REFERENCES school_payroll.payroll_batches(id) ON DELETE RESTRICT,
  selected_psp_provider text
    CHECK (selected_psp_provider IS NULL OR selected_psp_provider IN ('paystack', 'flutterwave', 'opay', 'interswitch')),
  employee_count integer NOT NULL DEFAULT 0 CHECK (employee_count >= 0),
  total_basic_minor bigint NOT NULL DEFAULT 0 CHECK (total_basic_minor >= 0),
  total_allowances_minor bigint NOT NULL DEFAULT 0 CHECK (total_allowances_minor >= 0),
  total_gross_minor bigint NOT NULL DEFAULT 0 CHECK (total_gross_minor >= 0),
  total_employee_deductions_minor bigint NOT NULL DEFAULT 0 CHECK (total_employee_deductions_minor >= 0),
  total_employer_contributions_minor bigint NOT NULL DEFAULT 0 CHECK (total_employer_contributions_minor >= 0),
  total_net_minor bigint NOT NULL DEFAULT 0 CHECK (total_net_minor >= 0),
  validation_warnings_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  prepared_by uuid NOT NULL,
  prepared_by_role text NOT NULL,
  reviewed_by uuid,
  reviewed_at timestamptz,
  submitted_by uuid,
  submitted_at timestamptz,
  approved_by uuid,
  approved_at timestamptz,
  finalized_by uuid,
  finalized_by_role text,
  finalized_at timestamptz,
  same_actor_finalized boolean NOT NULL DEFAULT false,
  payment_authorized_by uuid,
  payment_authorized_by_role text,
  payment_authorized_at timestamptz,
  payment_initiated_by uuid,
  payment_initiated_at timestamptz,
  rejection_reason text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_school_payroll_batch_number UNIQUE (tenant_id, school_id, batch_number)
);

CREATE INDEX IF NOT EXISTS ix_school_payroll_batches_school_period
  ON school_payroll.payroll_batches (tenant_id, school_id, period_code, created_at DESC);

-- -----------------------------------------------------------------------------
-- 8. Payroll Line Items (Immutable Once Batch is Finalized)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS school_payroll.payroll_line_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  payroll_batch_id uuid NOT NULL REFERENCES school_payroll.payroll_batches(id) ON DELETE RESTRICT,
  employee_profile_id uuid NOT NULL REFERENCES school_payroll.employee_profiles(id) ON DELETE RESTRICT,
  hr_employee_id uuid NOT NULL,
  csuid text,
  staff_number text NOT NULL,
  employee_name text NOT NULL,
  staff_category text NOT NULL,
  employment_status_snapshot text NOT NULL,
  basic_salary_minor bigint NOT NULL CHECK (basic_salary_minor >= 0),
  allowances_total_minor bigint NOT NULL DEFAULT 0 CHECK (allowances_total_minor >= 0),
  additional_earnings_minor bigint NOT NULL DEFAULT 0 CHECK (additional_earnings_minor >= 0),
  gross_pay_minor bigint NOT NULL CHECK (gross_pay_minor = basic_salary_minor + allowances_total_minor + additional_earnings_minor),
  paye_tax_minor bigint NOT NULL DEFAULT 0 CHECK (paye_tax_minor >= 0),
  pension_employee_minor bigint NOT NULL DEFAULT 0 CHECK (pension_employee_minor >= 0),
  pension_employer_minor bigint NOT NULL DEFAULT 0 CHECK (pension_employer_minor >= 0),
  other_employee_deductions_minor bigint NOT NULL DEFAULT 0 CHECK (other_employee_deductions_minor >= 0),
  total_employee_deductions_minor bigint NOT NULL CHECK (total_employee_deductions_minor = paye_tax_minor + pension_employee_minor + other_employee_deductions_minor),
  total_employer_contributions_minor bigint NOT NULL DEFAULT 0 CHECK (total_employer_contributions_minor >= 0),
  net_pay_minor bigint NOT NULL CHECK (net_pay_minor >= 0 AND net_pay_minor = gross_pay_minor - total_employee_deductions_minor),
  allowances_breakdown_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  deductions_breakdown_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  validation_warnings_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  bank_code_snapshot text,
  bank_name_snapshot text,
  account_name_snapshot text,
  account_number_masked_snapshot text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_school_payroll_line_batch_employee UNIQUE (tenant_id, payroll_batch_id, employee_profile_id)
);

CREATE INDEX IF NOT EXISTS ix_school_payroll_lines_batch
  ON school_payroll.payroll_line_items (tenant_id, school_id, payroll_batch_id);

-- -----------------------------------------------------------------------------
-- 9. Payroll Approvals (Append-Only Decision History)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS school_payroll.payroll_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  payroll_batch_id uuid NOT NULL REFERENCES school_payroll.payroll_batches(id) ON DELETE RESTRICT,
  action text NOT NULL
    CHECK (action IN ('calculated', 'reviewed', 'submitted', 'approved', 'rejected', 'finalized', 'payment_authorized', 'payment_initiated')),
  actor_user_id uuid NOT NULL,
  actor_role text NOT NULL,
  governance_mode text NOT NULL,
  same_actor_finalized boolean NOT NULL DEFAULT false,
  reason text,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- -----------------------------------------------------------------------------
-- 10. Payment Instructions & Reconciliations (Idempotent, No Raw PSP Secrets)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS school_payroll.payment_instructions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  payroll_batch_id uuid NOT NULL REFERENCES school_payroll.payroll_batches(id) ON DELETE RESTRICT,
  payroll_line_item_id uuid NOT NULL REFERENCES school_payroll.payroll_line_items(id) ON DELETE RESTRICT,
  employee_profile_id uuid NOT NULL REFERENCES school_payroll.employee_profiles(id) ON DELETE RESTRICT,
  idempotency_key text NOT NULL,
  psp_provider text NOT NULL
    CHECK (psp_provider IN ('paystack', 'flutterwave', 'opay', 'interswitch')),
  disbursement_mode text NOT NULL DEFAULT 'individual'
    CHECK (disbursement_mode IN ('bulk', 'individual')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency_code text NOT NULL DEFAULT 'NGN',
  status text NOT NULL DEFAULT 'prepared'
    CHECK (status IN ('prepared', 'authorized', 'submitted', 'processing', 'paid', 'failed', 'reversed', 'pending_verification', 'reconciliation_required')),
  provider_reference text,
  provider_transfer_code text,
  provider_status_raw text,
  provider_verified boolean NOT NULL DEFAULT false,
  verification_checked_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  parent_instruction_id uuid REFERENCES school_payroll.payment_instructions(id) ON DELETE RESTRICT,
  authorized_by uuid,
  initiated_by uuid,
  initiated_at timestamptz,
  settled_at timestamptz,
  failure_code text,
  failure_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_school_payroll_payment_idempotency UNIQUE (tenant_id, idempotency_key)
);

-- Prevent duplicate active or completed disbursements for the same payroll line item
CREATE UNIQUE INDEX IF NOT EXISTS ux_school_payroll_single_active_disbursement
  ON school_payroll.payment_instructions (tenant_id, payroll_batch_id, payroll_line_item_id)
  WHERE status IN ('prepared', 'authorized', 'submitted', 'processing', 'paid', 'pending_verification', 'reconciliation_required');

CREATE INDEX IF NOT EXISTS ix_school_payroll_payment_batch_status
  ON school_payroll.payment_instructions (tenant_id, school_id, payroll_batch_id, status);

CREATE TABLE IF NOT EXISTS school_payroll.payment_reconciliations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  payroll_batch_id uuid NOT NULL REFERENCES school_payroll.payroll_batches(id) ON DELETE RESTRICT,
  payment_instruction_id uuid NOT NULL REFERENCES school_payroll.payment_instructions(id) ON DELETE RESTRICT,
  psp_provider text NOT NULL,
  expected_amount_minor bigint NOT NULL CHECK (expected_amount_minor > 0),
  verified_provider_amount_minor bigint,
  provider_reference text,
  provider_status text NOT NULL,
  reconciliation_status text NOT NULL
    CHECK (reconciliation_status IN ('matched_paid', 'confirmed_failed', 'still_processing', 'amount_mismatch', 'discrepancy_manual_review')),
  notes text,
  reconciled_by uuid NOT NULL,
  reconciled_at timestamptz NOT NULL DEFAULT now()
);

-- -----------------------------------------------------------------------------
-- 11. Employee Payslips (Self-Scoped to Employee CSUID / HR Employee ID)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS school_payroll.payslips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  payroll_batch_id uuid NOT NULL REFERENCES school_payroll.payroll_batches(id) ON DELETE RESTRICT,
  payroll_line_item_id uuid NOT NULL REFERENCES school_payroll.payroll_line_items(id) ON DELETE RESTRICT,
  employee_profile_id uuid NOT NULL REFERENCES school_payroll.employee_profiles(id) ON DELETE RESTRICT,
  hr_employee_id uuid NOT NULL,
  csuid text,
  user_id uuid,
  period_code text NOT NULL,
  payslip_number text NOT NULL,
  currency_code text NOT NULL DEFAULT 'NGN',
  basic_salary_minor bigint NOT NULL CHECK (basic_salary_minor >= 0),
  allowances_total_minor bigint NOT NULL DEFAULT 0,
  additional_earnings_minor bigint NOT NULL DEFAULT 0,
  gross_pay_minor bigint NOT NULL,
  total_employee_deductions_minor bigint NOT NULL,
  total_employer_contributions_minor bigint NOT NULL DEFAULT 0,
  net_pay_minor bigint NOT NULL,
  allowances_breakdown_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  deductions_breakdown_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  payment_status text NOT NULL DEFAULT 'pending'
    CHECK (payment_status IN ('pending', 'authorized', 'processing', 'paid', 'failed', 'pending_verification', 'reconciliation_required')),
  verified_payment_reference text,
  paid_at timestamptz,
  issued_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_school_payroll_payslip_line UNIQUE (tenant_id, payroll_line_item_id),
  CONSTRAINT uq_school_payroll_payslip_number UNIQUE (tenant_id, school_id, payslip_number)
);

CREATE INDEX IF NOT EXISTS ix_school_payroll_payslips_csuid
  ON school_payroll.payslips (tenant_id, csuid, period_code DESC)
  WHERE csuid IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 12. F20 School Finance Accounting Integration Outbox (Idempotent)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS school_payroll.f20_accounting_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  payroll_batch_id uuid NOT NULL REFERENCES school_payroll.payroll_batches(id) ON DELETE RESTRICT,
  event_type text NOT NULL
    CHECK (event_type IN ('payroll_accrual', 'salary_disbursement', 'payroll_reversal')),
  idempotency_key text NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  currency_code text NOT NULL DEFAULT 'NGN',
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'posted', 'failed_retryable', 'f20_unavailable')),
  f20_journal_entry_id uuid,
  retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  last_error text,
  posted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_school_payroll_f20_idempotency UNIQUE (tenant_id, idempotency_key)
);

-- -----------------------------------------------------------------------------
-- 13. Append-Only Payroll Audit Events
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS school_payroll.audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES production.tenants(id) ON DELETE CASCADE,
  school_id uuid NOT NULL,
  actor_user_id uuid,
  actor_role text,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text NOT NULL,
  details_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_school_payroll_audit_school_time
  ON school_payroll.audit_events (tenant_id, school_id, created_at DESC);

-- -----------------------------------------------------------------------------
-- 14. Immutability Triggers (Finalized Batches, Line Items, Append-Only Tables)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION school_payroll.prevent_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'F21_APPEND_ONLY_VIOLATION: Table %.% is append-only; UPDATE and DELETE are prohibited.', TG_TABLE_SCHEMA, TG_TABLE_NAME;
END;
$$;

CREATE OR REPLACE FUNCTION school_payroll.prevent_finalized_payroll_batch_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  finalized_states CONSTANT text[] := ARRAY[
    'FINALIZED',
    'PAYMENT_AUTHORIZED',
    'PAYMENT_INITIATED',
    'PROCESSING',
    'PAID',
    'PARTIALLY_PAID',
    'FAILED',
    'RECONCILIATION_REQUIRED'
  ];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = ANY(finalized_states) THEN
      RAISE EXCEPTION 'F21_FINALIZED_BATCH_IMMUTABLE: Cannot delete finalized payroll batch %.', OLD.id;
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status = ANY(finalized_states) THEN
    IF NEW.status NOT IN (
      'FINALIZED', 'PAYMENT_AUTHORIZED', 'PAYMENT_INITIATED', 'PROCESSING',
      'PAID', 'PARTIALLY_PAID', 'FAILED', 'RECONCILIATION_REQUIRED'
    ) THEN
      RAISE EXCEPTION 'F21_FINALIZED_BATCH_IMMUTABLE: Cannot revert finalized payroll batch % to %.', OLD.id, NEW.status;
    END IF;
    IF NEW.total_basic_minor IS DISTINCT FROM OLD.total_basic_minor
      OR NEW.total_allowances_minor IS DISTINCT FROM OLD.total_allowances_minor
      OR NEW.total_gross_minor IS DISTINCT FROM OLD.total_gross_minor
      OR NEW.total_employee_deductions_minor IS DISTINCT FROM OLD.total_employee_deductions_minor
      OR NEW.total_employer_contributions_minor IS DISTINCT FROM OLD.total_employer_contributions_minor
      OR NEW.total_net_minor IS DISTINCT FROM OLD.total_net_minor
      OR NEW.employee_count IS DISTINCT FROM OLD.employee_count
      OR NEW.period_code IS DISTINCT FROM OLD.period_code
      OR NEW.finalized_by IS DISTINCT FROM OLD.finalized_by
      OR NEW.finalized_at IS DISTINCT FROM OLD.finalized_at THEN
      RAISE EXCEPTION 'F21_FINALIZED_BATCH_IMMUTABLE: Financial totals and finalization proof of batch % are immutable.', OLD.id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION school_payroll.prevent_finalized_line_item_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_batch_status text;
  v_batch_id uuid;
BEGIN
  v_batch_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.payroll_batch_id ELSE NEW.payroll_batch_id END;
  SELECT status INTO v_batch_status
  FROM school_payroll.payroll_batches
  WHERE id = v_batch_id;

  IF v_batch_status IN (
    'FINALIZED', 'PAYMENT_AUTHORIZED', 'PAYMENT_INITIATED', 'PROCESSING',
    'PAID', 'PARTIALLY_PAID', 'FAILED', 'RECONCILIATION_REQUIRED'
  ) THEN
    RAISE EXCEPTION 'F21_FINALIZED_LINE_IMMUTABLE: Payroll line items for finalized batch % cannot be modified or deleted.', v_batch_id;
  END IF;

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

DROP TRIGGER IF EXISTS trg_school_payroll_salary_history_immutable ON school_payroll.salary_history;
CREATE TRIGGER trg_school_payroll_salary_history_immutable
  BEFORE UPDATE OR DELETE ON school_payroll.salary_history
  FOR EACH ROW EXECUTE FUNCTION school_payroll.prevent_append_only_mutation();

DROP TRIGGER IF EXISTS trg_school_payroll_approvals_immutable ON school_payroll.payroll_approvals;
CREATE TRIGGER trg_school_payroll_approvals_immutable
  BEFORE UPDATE OR DELETE ON school_payroll.payroll_approvals
  FOR EACH ROW EXECUTE FUNCTION school_payroll.prevent_append_only_mutation();

DROP TRIGGER IF EXISTS trg_school_payroll_audit_immutable ON school_payroll.audit_events;
CREATE TRIGGER trg_school_payroll_audit_immutable
  BEFORE UPDATE OR DELETE ON school_payroll.audit_events
  FOR EACH ROW EXECUTE FUNCTION school_payroll.prevent_append_only_mutation();

DROP TRIGGER IF EXISTS trg_school_payroll_batch_immutable ON school_payroll.payroll_batches;
CREATE TRIGGER trg_school_payroll_batch_immutable
  BEFORE UPDATE OR DELETE ON school_payroll.payroll_batches
  FOR EACH ROW EXECUTE FUNCTION school_payroll.prevent_finalized_payroll_batch_mutation();

DROP TRIGGER IF EXISTS trg_school_payroll_line_item_immutable ON school_payroll.payroll_line_items;
CREATE TRIGGER trg_school_payroll_line_item_immutable
  BEFORE UPDATE OR DELETE ON school_payroll.payroll_line_items
  FOR EACH ROW EXECUTE FUNCTION school_payroll.prevent_finalized_line_item_mutation();

-- -----------------------------------------------------------------------------
-- 15. Forced RLS, REVOKE ALL FROM PUBLIC & Tenant Immutability Triggers
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  tbl text;
  payroll_tables CONSTANT text[] := ARRAY[
    'school_payroll.governance_configs',
    'school_payroll.salary_grades',
    'school_payroll.employee_profiles',
    'school_payroll.salary_history',
    'school_payroll.allowance_categories',
    'school_payroll.employee_allowances',
    'school_payroll.deduction_categories',
    'school_payroll.employee_deductions',
    'school_payroll.payroll_periods',
    'school_payroll.payroll_batches',
    'school_payroll.payroll_line_items',
    'school_payroll.payroll_approvals',
    'school_payroll.payment_instructions',
    'school_payroll.payment_reconciliations',
    'school_payroll.payslips',
    'school_payroll.f20_accounting_events',
    'school_payroll.audit_events'
  ];
BEGIN
  FOREACH tbl IN ARRAY payroll_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL ' ||
      'USING (production.is_verified_tenant_context(tenant_id)) ' ||
      'WITH CHECK (production.is_verified_tenant_context(tenant_id))',
      tbl
    );
    EXECUTE format('DROP TRIGGER IF EXISTS prevent_tenant_column_change_trg ON %s', tbl);
    EXECUTE format(
      'CREATE TRIGGER prevent_tenant_column_change_trg ' ||
      'BEFORE UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION production.prevent_tenant_column_change()',
      tbl
    );
  END LOOP;
END;
$$;

-- -----------------------------------------------------------------------------
-- 16. Seed SCHOOL_BURSAR Role & F21 Granular Payroll Permissions
--     Note: SCHOOL_BURSAR / bursar NEVER receives payroll.finalize or
--     payroll.payment.authorize by default.
-- -----------------------------------------------------------------------------
INSERT INTO production.roles (code, description, system_role) VALUES
  ('school_bursar', 'School Bursar responsible for payroll operations, preparation, submission, and payment execution after authorization', true)
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.permissions (code, description) VALUES
  ('payroll.view', 'View school payroll configurations, periods, batches, and summaries'),
  ('payroll.staff.manage', 'Manage school staff payroll profiles, bank details, and eligibility bindings to HR'),
  ('payroll.compensation.manage', 'Manage staff basic salaries, salary grades, increments, and retroactive adjustments'),
  ('payroll.allowances.manage', 'Manage staff allowance categories and individual/recurring allowances'),
  ('payroll.deductions.manage', 'Manage staff deductions, statutory PAYE/pension rules, loans, and adjustments'),
  ('payroll.prepare', 'Create, calculate, recalculate, and prepare payroll batches'),
  ('payroll.submit', 'Submit prepared payroll batches for finalizing authorization'),
  ('payroll.review', 'Review submitted payroll batches, exceptions, and employee breakdowns'),
  ('payroll.finalize', 'Finalize and lock approved payroll batches (restricted to finalizing authority)'),
  ('payroll.payment.authorize', 'Authorize finalized payroll batches for PSP disbursement (restricted to finalizing authority)'),
  ('payroll.payment.initiate', 'Initiate authorized payroll disbursements via school-provisioned PSPs'),
  ('payroll.payment.view', 'View payroll payment instructions, provider references, and settlement status'),
  ('payroll.reconcile', 'Verify ambiguous disbursement timeouts, retry verified failures, and reconcile payroll payments'),
  ('payroll.reports.view', 'View payroll registers, deduction schedules, and audit reports'),
  ('payroll.configuration.manage', 'Configure school payroll governance mode (Modes A/B/C), tax/pension policy, and default PSP'),
  ('payroll.self.read', 'Read own employee payslips, salary history, allowances, and verified payment status')
ON CONFLICT (code) DO NOTHING;

INSERT INTO production.role_permissions (role_code, permission_code) VALUES
  -- Proprietor (Finalizing Authority in Mode A; full oversight & configuration)
  ('proprietor', 'payroll.view'),
  ('proprietor', 'payroll.review'),
  ('proprietor', 'payroll.finalize'),
  ('proprietor', 'payroll.payment.authorize'),
  ('proprietor', 'payroll.payment.view'),
  ('proprietor', 'payroll.reports.view'),
  ('proprietor', 'payroll.configuration.manage'),
  -- Principal (Operational + Finalizing Authority in Modes B & C; runtime governance enforces mode)
  ('principal', 'payroll.view'),
  ('principal', 'payroll.staff.manage'),
  ('principal', 'payroll.compensation.manage'),
  ('principal', 'payroll.allowances.manage'),
  ('principal', 'payroll.deductions.manage'),
  ('principal', 'payroll.prepare'),
  ('principal', 'payroll.submit'),
  ('principal', 'payroll.review'),
  ('principal', 'payroll.finalize'),
  ('principal', 'payroll.payment.authorize'),
  ('principal', 'payroll.payment.initiate'),
  ('principal', 'payroll.payment.view'),
  ('principal', 'payroll.reconcile'),
  ('principal', 'payroll.reports.view'),
  ('principal', 'payroll.configuration.manage'),
  -- School Admin / Tenant Admin (Governance & configuration + read oversight; NOT finalizing authority by default)
  ('school_admin', 'payroll.view'),
  ('school_admin', 'payroll.payment.view'),
  ('school_admin', 'payroll.reports.view'),
  ('school_admin', 'payroll.configuration.manage'),
  ('tenant_admin', 'payroll.view'),
  ('tenant_admin', 'payroll.payment.view'),
  ('tenant_admin', 'payroll.reports.view'),
  ('tenant_admin', 'payroll.configuration.manage'),
  -- School Bursar & legacy bursar alias (Operational preparation & execution ONLY — NEVER finalize or authorize payment)
  ('school_bursar', 'payroll.view'),
  ('school_bursar', 'payroll.staff.manage'),
  ('school_bursar', 'payroll.compensation.manage'),
  ('school_bursar', 'payroll.allowances.manage'),
  ('school_bursar', 'payroll.deductions.manage'),
  ('school_bursar', 'payroll.prepare'),
  ('school_bursar', 'payroll.submit'),
  ('school_bursar', 'payroll.review'),
  ('school_bursar', 'payroll.payment.initiate'),
  ('school_bursar', 'payroll.payment.view'),
  ('school_bursar', 'payroll.reconcile'),
  ('school_bursar', 'payroll.reports.view'),
  ('bursar', 'payroll.view'),
  ('bursar', 'payroll.staff.manage'),
  ('bursar', 'payroll.compensation.manage'),
  ('bursar', 'payroll.allowances.manage'),
  ('bursar', 'payroll.deductions.manage'),
  ('bursar', 'payroll.prepare'),
  ('bursar', 'payroll.submit'),
  ('bursar', 'payroll.review'),
  ('bursar', 'payroll.payment.initiate'),
  ('bursar', 'payroll.payment.view'),
  ('bursar', 'payroll.reconcile'),
  ('bursar', 'payroll.reports.view'),
  -- Staff self-service payslip access ONLY (strictly owner-scoped at runtime)
  ('teacher', 'payroll.self.read'),
  ('non_teaching_staff', 'payroll.self.read'),
  ('staff', 'payroll.self.read'),
  ('hod', 'payroll.self.read'),
  ('vice_principal', 'payroll.self.read'),
  ('school_bursar', 'payroll.self.read'),
  ('bursar', 'payroll.self.read'),
  ('principal', 'payroll.self.read')
ON CONFLICT (role_code, permission_code) DO NOTHING;
