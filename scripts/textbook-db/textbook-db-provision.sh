#!/usr/bin/env bash
set -euo pipefail

# Textbook Governance Database Provisioning Script
# Non-destructive, idempotent, zero hardcoded credentials.
# Reads MIGRATION_DATABASE_URL, DATABASE_URL, or standard PG* environment variables.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

if [[ -z "${MIGRATION_DATABASE_URL:-}" && -z "${DATABASE_URL:-}" && -z "${PGHOST:-}" ]]; then
  echo "[textbook-db-provision] ERROR: PostgreSQL connection environment variables are not set." >&2
  echo "  Provide MIGRATION_DATABASE_URL, DATABASE_URL, or PGHOST/PGDATABASE/PGUSER/PGPASSWORD." >&2
  exit 2
fi

if ! command -v npx >/dev/null 2>&1; then
  echo "[textbook-db-provision] ERROR: npx is required but not installed in PATH." >&2
  exit 2
fi

echo "[textbook-db-provision] Verifying PostgreSQL connectivity and provisioning central_textbooks schema..."
(
  cd "${REPO_ROOT}"
  npx tsx server/textbooks/governanceCli.ts provision "$@"
)
echo "[textbook-db-provision] Completed successfully."
