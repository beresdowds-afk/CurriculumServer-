#!/usr/bin/env bash
# =============================================================================
# Automated Provisioning & Migration Script for SIRAT
# (School Instance Reusable Authentication Template)
#
# Responsibilities:
#   1. Verify required environment prerequisites (DATABASE_URL / CONTROL_PLANE_SECRET)
#   2. Execute forward-only SQL migration 052_school_instance_reusable_auth_template.sql
#      (or full repository migration suite via scripts/run-migrations.sh)
#   3. Verify Forced Row-Level Security on all SIRAT tables under PostgreSQL
#   4. Execute automated SIRAT security & provisioning acceptance tests
#
# Usage:
#   DATABASE_URL="postgres://..." CONTROL_PLANE_SECRET="..." ./scripts/provision-sirat-auth.sh
#   ./scripts/provision-sirat-auth.sh --tests-only
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
MIGRATION_FILE="${REPO_ROOT}/src/db/migrations/052_school_instance_reusable_auth_template.sql"
TESTS_ONLY=false

for arg in "$@"; do
  case "$arg" in
    --tests-only)
      TESTS_ONLY=true
      ;;
    *)
      echo "[SIRAT] Unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

echo "[SIRAT] Starting School Instance Reusable Authentication Template provisioning check..."

if [[ ! -f "${MIGRATION_FILE}" ]]; then
  echo "[SIRAT] ERROR: Migration file missing at ${MIGRATION_FILE}" >&2
  exit 1
fi

if [[ "${TESTS_ONLY}" == "false" ]]; then
  if [[ -z "${DATABASE_URL:-}" ]]; then
    echo "[SIRAT] ERROR: DATABASE_URL is required to apply migration 052. Pass --tests-only to run unit/security acceptance tests without live PostgreSQL." >&2
    exit 1
  fi

  if ! command -v psql >/dev/null 2>&1; then
    echo "[SIRAT] ERROR: psql client is not installed in PATH." >&2
    exit 1
  fi

  echo "[SIRAT] Applying forward-only SQL migration 052_school_instance_reusable_auth_template.sql..."
  psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -f "${MIGRATION_FILE}"

  echo "[SIRAT] Verifying Forced RLS on all SIRAT tables..."
  psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -c "
    DO \$\$
    DECLARE
      tbl TEXT;
      rls_enabled BOOLEAN;
      rls_forced BOOLEAN;
    BEGIN
      FOREACH tbl IN ARRAY ARRAY[
        'school_auth_configurations',
        'user_external_identities',
        'session_refresh_tokens',
        'password_recovery_challenges',
        'central_iam_verifications',
        'school_custom_roles'
      ] LOOP
        SELECT c.relrowsecurity, c.relforcerowsecurity
        INTO rls_enabled, rls_forced
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'production' AND c.relname = tbl;

        IF NOT COALESCE(rls_enabled, false) OR NOT COALESCE(rls_forced, false) THEN
          RAISE EXCEPTION 'Forced RLS verification failed for production.%', tbl;
        END IF;
      END LOOP;
    END \$\$;
  "
  echo "[SIRAT] Forced RLS verification passed for all 6 SIRAT tables."
fi

echo "[SIRAT] Running SIRAT automated security & provisioning acceptance tests..."
cd "${REPO_ROOT}"
npx tsx --test server/authorization/siratAuthTemplate.test.ts src/components/SchoolAuthPortal.test.tsx

echo "[SIRAT] Provisioning and acceptance verification completed successfully."
