#!/usr/bin/env bash
set -euo pipefail

# Shared-Database Tenant Schema Readiness & Forced-RLS Boundary Verification Script
#
# Explicit Architectural Scope (CFIPRE Part 7.5):
#   This script does NOT create a new physical PostgreSQL database.
#   Instead, for a given tenant UUID on the shared PostgreSQL boundary, it:
#     1. Verifies/applies repository versioned migrations via scripts/run-migrations.sh
#        using explicit MIGRATION_DATABASE_URL (fallback to runtime DATABASE_URL is prohibited).
#     2. Verifies that PostgreSQL Row-Level Security (RLS) AND FORCE ROW LEVEL SECURITY
#        are enforced across tenant-scoped schemas (production, school_finance, billing).
#
# Never logs raw database connection strings or credentials.

TENANT_ID="${1:-}"
DRY_RUN="false"

shift || true
for arg in "$@"; do
  case "$arg" in
    --dry-run)
      DRY_RUN="true"
      ;;
    *)
      echo "ERROR: Unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

if [[ ! "${TENANT_ID}" =~ ^[0-9a-fA-F-]{36}$ ]]; then
  echo "ERROR: A valid tenant UUID is required as the first argument." >&2
  exit 1
fi

RESOLVED_DB_URL="${MIGRATION_DATABASE_URL:-}"
if [[ -z "${RESOLVED_DB_URL}" ]]; then
  echo "ERROR: MIGRATION_DATABASE_URL must be explicitly set (fallback to runtime DATABASE_URL is prohibited)." >&2
  exit 1
fi
if [[ -n "${DATABASE_URL:-}" && "${RESOLVED_DB_URL}" == "${DATABASE_URL}" ]]; then
  echo "ERROR: MIGRATION_DATABASE_URL must not match runtime DATABASE_URL." >&2
  exit 1
fi
export MIGRATION_DATABASE_URL="${RESOLVED_DB_URL}"

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[provision-tenant-db] Dry-run for tenant ${TENANT_ID}: checking shared-database migration status (zero mutations)..."
  ./scripts/run-migrations.sh --dry-run
  echo "[provision-tenant-db] Dry-run complete for tenant ${TENANT_ID}."
  exit 0
fi

if ! command -v psql >/dev/null 2>&1; then
  echo "ERROR: psql is required to verify tenant PostgreSQL Forced-RLS boundaries." >&2
  exit 1
fi

echo "[provision-tenant-db] Verifying shared-database schema migrations for tenant ${TENANT_ID}..."
./scripts/run-migrations.sh

echo "[provision-tenant-db] Verifying PostgreSQL RLS and FORCE ROW LEVEL SECURITY across production, school_finance, and billing..."
UNPROTECTED_TABLES="$(psql "${RESOLVED_DB_URL}" -v ON_ERROR_STOP=1 -tAc "
  SELECT t.schemaname || '.' || t.tablename
  FROM pg_tables t
  JOIN pg_class c ON c.relname = t.tablename
  JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
  WHERE t.schemaname IN ('production', 'school_finance', 'billing')
    AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity);
")"

if [[ -n "${UNPROTECTED_TABLES}" ]]; then
  echo "ERROR: Forced RLS is missing on tenant-scoped tables:" >&2
  echo "${UNPROTECTED_TABLES}" >&2
  exit 1
fi

echo "[provision-tenant-db] Shared-database schema readiness and Forced-RLS boundary verified for tenant ${TENANT_ID}."
