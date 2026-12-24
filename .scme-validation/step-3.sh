#!/usr/bin/env bash
# ==============================================================================
# SCME CI Validation — Step 3: Ephemeral PG17 Migration & SCME Test Execution
# ==============================================================================
# Strictly bounded to isolated ephemeral CI PostgreSQL 17 containers.
# Fails closed on production environments or non-private database hosts.
# ==============================================================================

set -euo pipefail
set +x
umask 077

if [[ "${NODE_ENV:-}" == "production" || "${SCME_ENVIRONMENT:-}" == "PRODUCTION" || -n "${K_SERVICE:-}" ]]; then
  echo "ERROR: SCME validation step-3 is strictly prohibited in production or Cloud Run runtimes." >&2
  exit 1
fi

if [[ "${SCME_VALIDATION_EPHEMERAL_CI:-0}" != "1" ]]; then
  echo "ERROR: Fail-closed guard — set SCME_VALIDATION_EPHEMERAL_CI=1 inside an isolated CI worker to run step-3." >&2
  exit 1
fi

IP_FILE="${SCME_POSTGRES_IP_FILE:-/workspace/.scme-postgres-ip}"
if [[ ! -f "${IP_FILE}" || ! -r "${IP_FILE}" ]]; then
  echo "ERROR: Ephemeral PostgreSQL IP file '${IP_FILE}' not found. Run step-1 in CI first." >&2
  exit 1
fi

POSTGRES_IP="$(tr -d '[:space:]' < "${IP_FILE}")"

is_private_or_loopback_ipv4() {
  local ip="$1"
  if [[ ! "${ip}" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]]; then
    return 1
  fi
  local o1="${BASH_REMATCH[1]}"
  local o2="${BASH_REMATCH[2]}"
  local o3="${BASH_REMATCH[3]}"
  local o4="${BASH_REMATCH[4]}"
  if (( o1 > 255 || o2 > 255 || o3 > 255 || o4 > 255 )); then
    return 1
  fi
  if (( o1 == 127 || o1 == 10 )); then
    return 0
  fi
  if (( o1 == 172 && o2 >= 16 && o2 <= 31 )); then
    return 0
  fi
  if (( o1 == 192 && o2 == 168 )); then
    return 0
  fi
  return 1
}

if ! is_private_or_loopback_ipv4 "${POSTGRES_IP}"; then
  echo "ERROR: Refusing non-ephemeral/non-private PostgreSQL target IP in '${IP_FILE}'." >&2
  exit 1
fi

PG_MIGRATOR_USER="${SCME_CI_PG_MIGRATOR_USER:-scme_ci_migrator}"
PG_MIGRATOR_PASSWORD="${SCME_CI_PG_MIGRATOR_PASSWORD:-scme_ci_migrator_password}"
PG_RUNTIME_USER="${SCME_CI_PG_RUNTIME_USER:-scme_ci_user}"
PG_RUNTIME_PASSWORD="${SCME_CI_PG_RUNTIME_PASSWORD:-scme_ci_password}"
PG_DB="${SCME_CI_PG_DB:-scme_ci_db}"

export NODE_ENV="test"
export DATABASE_PROVIDER="standard_postgres"
export PGSSLMODE="disable"
export MIGRATION_PGSSLMODE="disable"
export CONTROL_PLANE_SECRET="${CONTROL_PLANE_SECRET:-test-only-control-plane-context-key-32-chars}"
export DATABASE_URL="postgres://${PG_RUNTIME_USER}:${PG_RUNTIME_PASSWORD}@${POSTGRES_IP}:5432/${PG_DB}"
export MIGRATION_DATABASE_URL="postgres://${PG_MIGRATOR_USER}:${PG_MIGRATOR_PASSWORD}@${POSTGRES_IP}:5432/${PG_DB}"

if [[ "${MIGRATION_DATABASE_URL}" == "${DATABASE_URL}" ]]; then
  echo "ERROR: MIGRATION_DATABASE_URL and DATABASE_URL must use distinct credentials." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

npm run db:migrate
npm run test:scme
