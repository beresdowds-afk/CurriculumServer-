#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

TESTS_ONLY="false"
if [[ "${1:-}" == "--tests-only" ]]; then
  TESTS_ONLY="true"
fi

echo "==> Curriculum Flow Human Resource Management Suite (CF-HR) Provisioning & Verification"
echo "    Template: curriculum-flow-hr-management@1.0.0 | Feature: feat_hr_management"

if [[ "$TESTS_ONLY" == "false" ]]; then
  if [[ -z "${DATABASE_URL:-}" ]]; then
    echo "ERROR: DATABASE_URL is required to apply migration 053 and verify PostgreSQL Forced RLS." >&2
    echo "       Pass --tests-only to run the automated CF-HR test suite without a live database." >&2
    exit 1
  fi

  echo "==> Applying migration 053_curriculum_flow_hr_management_template.sql..."
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "src/db/migrations/053_curriculum_flow_hr_management_template.sql"

  echo "==> Verifying Forced RLS on all 25 production.hr_* tables..."
  UNPROTECTED="$(psql "$DATABASE_URL" -Atc "
    SELECT tablename FROM pg_tables t
    JOIN pg_class c ON c.relname = t.tablename
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
    WHERE t.schemaname = 'production'
      AND t.tablename LIKE 'hr_%'
      AND NOT (c.relrowsecurity AND c.relforcerowsecurity);
  ")"
  if [[ -n "$UNPROTECTED" ]]; then
    echo "ERROR: Forced RLS missing on tables: $UNPROTECTED" >&2
    exit 1
  fi

  echo "==> Verifying append-only immutability triggers on hr_employment_history and hr_audit_logs..."
  TRIGGER_COUNT="$(psql "$DATABASE_URL" -Atc "
    SELECT COUNT(*) FROM pg_trigger tg
    JOIN pg_class c ON c.oid = tg.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'production'
      AND c.relname IN ('hr_employment_history', 'hr_audit_logs')
      AND tg.tgname LIKE '%immutable%';
  ")"
  if [[ "${TRIGGER_COUNT:-0}" -lt 2 ]]; then
    echo "ERROR: Expected immutability triggers on hr_employment_history and hr_audit_logs." >&2
    exit 1
  fi
  echo "==> PostgreSQL migration 053 and Forced RLS verification PASSED."
fi

echo "==> Running CF-HR backend & UI acceptance tests..."
npx tsx --test server/hr/hrManagement.test.ts src/components/HrManagementUi.test.tsx

echo "==> Running capability gate and provisioning readiness regression tests..."
npx tsx --test server/capabilities/productionCapabilityRegistry.test.ts server/features/provisioningReadiness.test.ts

echo "==> CF-HR verification PASSED."
