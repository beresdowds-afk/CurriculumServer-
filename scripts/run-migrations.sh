#!/usr/bin/env bash
set -euo pipefail

# Idempotent PostgreSQL migration runner with checksum and status verification.
# Fails closed when DATABASE_URL is absent or any migration fails.

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL is required to execute PostgreSQL migrations." >&2
  exit 1
fi

echo "[run-migrations] Applying pending PostgreSQL migrations..."
npm run db:migrate

echo "[run-migrations] Verifying final migration status..."
npm run db:migrate:status

echo "[run-migrations] Migration execution and verification completed successfully."
