#!/usr/bin/env bash
set -euo pipefail

# Unified PostgreSQL / Supabase migration runner aligned with server/db/migrate.ts.
# Production requires an explicit MIGRATION_DATABASE_URL (direct or Supavisor session
# pooler on port 5432) that is distinct from the restricted runtime DATABASE_URL.
# Never logs raw connection strings.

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

if [[ "${NODE_ENV:-}" == "production" ]]; then
  if [[ -z "${MIGRATION_DATABASE_URL:-}" ]]; then
    echo "ERROR: MIGRATION_DATABASE_URL must be explicitly set in production (fallback to runtime DATABASE_URL is prohibited)." >&2
    exit 1
  fi
  if [[ -n "${DATABASE_URL:-}" && "${MIGRATION_DATABASE_URL}" == "${DATABASE_URL}" ]]; then
    echo "ERROR: MIGRATION_DATABASE_URL must not match runtime DATABASE_URL in production." >&2
    exit 1
  fi
  RESOLVED_DB_URL="${MIGRATION_DATABASE_URL}"
else
  RESOLVED_DB_URL="${MIGRATION_DATABASE_URL:-${DATABASE_URL:-}}"
  if [[ -z "${RESOLVED_DB_URL}" ]]; then
    echo "ERROR: MIGRATION_DATABASE_URL (or local fallback DATABASE_URL) must be set before running migrations." >&2
    exit 1
  fi
fi

# Reject Supavisor transaction pooling (port 6543 / pool_mode=transaction) because
# migrations require session-level pg_advisory_lock.
CHECK_URL="${RESOLVED_DB_URL}" node -e "
  try {
    const u = new URL(process.env.CHECK_URL || '');
    const port = u.port ? Number(u.port) : 5432;
    const poolMode = (u.searchParams.get('pool_mode') || '').toLowerCase();
    const pgbouncer = (u.searchParams.get('pgbouncer') || '').toLowerCase();
    if (port === 6543 || poolMode === 'transaction' || pgbouncer === 'true') {
      console.error('ERROR: Migrations cannot run over Supavisor transaction pooling (port 6543 / pool_mode=transaction). Use direct or Supavisor session mode (port 5432).');
      process.exit(1);
    }
  } catch {
    console.error('ERROR: MIGRATION_DATABASE_URL is malformed.');
    process.exit(1);
  }
"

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
