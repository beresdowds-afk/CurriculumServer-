#!/usr/bin/env bash
set -euo pipefail

# Unified PostgreSQL migration runner aligned with server/db/migrate.ts.
# Precedence: MIGRATION_DATABASE_URL > DATABASE_URL. Never logs raw connection strings.

DRY_RUN="false"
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

RESOLVED_DB_URL="${MIGRATION_DATABASE_URL:-${DATABASE_URL:-}}"
if [[ -z "${RESOLVED_DB_URL}" ]]; then
  echo "ERROR: MIGRATION_DATABASE_URL (or fallback DATABASE_URL) must be set before running migrations." >&2
  exit 1
fi

export MIGRATION_DATABASE_URL="${RESOLVED_DB_URL}"

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[run-migrations] Dry-run mode: inspecting migration status without applying SQL..."
  npm run db:migrate:status
  echo "[run-migrations] Dry-run inspection completed (zero mutations)."
  exit 0
fi

echo "[run-migrations] Applying versioned SQL migrations via authoritative server/db/migrate.ts..."
npm run db:migrate

echo "[run-migrations] Verifying migration status..."
npm run db:migrate:status

echo "[run-migrations] All migrations applied and verified."
