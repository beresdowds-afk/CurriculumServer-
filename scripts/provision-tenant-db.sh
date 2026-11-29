#!/usr/bin/env bash
set -euo pipefail

# Idempotent tenant PostgreSQL schema/RLS readiness check & migration trigger.
# Usage: ./scripts/provision-tenant-db.sh <tenant_uuid>

TENANT_ID="${1:-}"
if [[ ! "${TENANT_ID}" =~ ^[0-9a-fA-F-]{36}$ ]]; then
  echo "ERROR: A valid tenant UUID argument is required." >&2
  exit 1
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL is required." >&2
  exit 1
fi

if ! command -v psql >/dev/null 2>&1; then
  echo "ERROR: psql CLI is not installed in this environment." >&2
  exit 1
fi

echo "[provision-tenant-db] Ensuring schema migrations are current..."
./scripts/run-migrations.sh

echo "[provision-tenant-db] Verifying Forced RLS across production, school_finance, and billing schemas..."
UNPROTECTED_COUNT=$(psql "${DATABASE_URL}" -tAc "
  SELECT count(*)
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('production', 'school_finance', 'billing')
    AND c.relkind = 'r'
    AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity);
")

if [[ "${UNPROTECTED_COUNT}" != "0" ]]; then
  echo "ERROR: Detected ${UNPROTECTED_COUNT} table(s) without Forced RLS enabled." >&2
  exit 1
fi

echo "[provision-tenant-db] Tenant ${TENANT_ID} database boundary verified cleanly."
