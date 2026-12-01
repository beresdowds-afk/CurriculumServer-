#!/usr/bin/env bash
set -euo pipefail

# Textbook Governance Idempotent Policy Seeding Script
# Seeds baseline class-level policies ONLY for existing NERDC classes in PostgreSQL
# that do not yet have a configured policy. NEVER overwrites Super Admin customizations.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

if [[ -z "${MIGRATION_DATABASE_URL:-}" && -z "${DATABASE_URL:-}" && -z "${PGHOST:-}" ]]; then
  echo "[textbook-policy-seed] ERROR: PostgreSQL connection environment variables are not set." >&2
  echo "  Provide MIGRATION_DATABASE_URL, DATABASE_URL, or PGHOST/PGDATABASE/PGUSER/PGPASSWORD." >&2
  exit 2
fi

if ! command -v npx >/dev/null 2>&1; then
  echo "[textbook-policy-seed] ERROR: npx is required but not installed in PATH." >&2
  exit 2
fi

echo "[textbook-policy-seed] Running idempotent baseline policy seed against dynamic NERDC curriculum classes..."
(
  cd "${REPO_ROOT}"
  npx tsx server/textbooks/governanceCli.ts seed "$@"
)
echo "[textbook-policy-seed] Policy seeding completed safely."
