#!/usr/bin/env bash
set -euo pipefail

# Textbook Governance Schema & Safety Verification Script
# Verifies governance tables, forced RLS policies, immutability & publication triggers,
# mandatory active global policy, and NERDC curriculum schema accessibility.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

if [[ -z "${MIGRATION_DATABASE_URL:-}" && -z "${DATABASE_URL:-}" && -z "${PGHOST:-}" ]]; then
  echo "[textbook-db-verify] ERROR: PostgreSQL connection environment variables are not set." >&2
  echo "  Provide MIGRATION_DATABASE_URL, DATABASE_URL, or PGHOST/PGDATABASE/PGUSER/PGPASSWORD." >&2
  exit 2
fi

if ! command -v npx >/dev/null 2>&1; then
  echo "[textbook-db-verify] ERROR: npx is required but not installed in PATH." >&2
  exit 2
fi

echo "[textbook-db-verify] Verifying textbook governance database integrity..."
(
  cd "${REPO_ROOT}"
  npx tsx server/textbooks/governanceCli.ts verify "$@"
)
echo "[textbook-db-verify] Verification passed."
