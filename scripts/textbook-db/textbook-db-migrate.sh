#!/usr/bin/env bash
set -euo pipefail

# Textbook Governance Database Migration Script
# Runs versioned SQL migrations (including 055_textbook_generation_governance_control_plane.sql)
# safely and idempotently without destroying existing curriculum or textbook data.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

if [[ -z "${MIGRATION_DATABASE_URL:-}" && -z "${DATABASE_URL:-}" && -z "${PGHOST:-}" ]]; then
  echo "[textbook-db-migrate] ERROR: PostgreSQL connection environment variables are not set." >&2
  echo "  Provide MIGRATION_DATABASE_URL, DATABASE_URL, or PGHOST/PGDATABASE/PGUSER/PGPASSWORD." >&2
  exit 2
fi

if ! command -v npx >/dev/null 2>&1; then
  echo "[textbook-db-migrate] ERROR: npx is required but not installed in PATH." >&2
  exit 2
fi

echo "[textbook-db-migrate] Applying versioned SQL migrations..."
(
  cd "${REPO_ROOT}"
  npx tsx server/textbooks/governanceCli.ts migrate "$@"
)
echo "[textbook-db-migrate] Migrations verified and up to date."
