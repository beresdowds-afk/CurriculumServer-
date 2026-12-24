#!/usr/bin/env bash
# ==============================================================================
# SCME CI Validation — Step 1: Ephemeral PostgreSQL 17 Test Container Bootstrap
# ==============================================================================
# Strictly bounded to isolated ephemeral CI validation runs.
# NEVER authorizes production mutations, Cloud Run deployment, or live DB access.
# ==============================================================================

set -euo pipefail
set +x
umask 077

if [[ "${NODE_ENV:-}" == "production" || "${SCME_ENVIRONMENT:-}" == "PRODUCTION" || -n "${K_SERVICE:-}" ]]; then
  echo "ERROR: SCME validation step-1 is strictly prohibited in production or Cloud Run runtimes." >&2
  exit 1
fi

if [[ "${SCME_VALIDATION_EPHEMERAL_CI:-0}" != "1" ]]; then
  echo "ERROR: Fail-closed guard — set SCME_VALIDATION_EPHEMERAL_CI=1 inside an isolated CI worker to run step-1." >&2
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker CLI is required to start the ephemeral scme-postgres test container." >&2
  exit 1
fi

CONTAINER_NAME="${SCME_CI_PG_CONTAINER:-scme-postgres}"
DOCKER_NETWORK="${SCME_CI_DOCKER_NETWORK:-cloudbuild}"
PG_IMAGE="${SCME_CI_PG_IMAGE:-postgres:17-alpine}"
PG_MIGRATOR_USER="${SCME_CI_PG_MIGRATOR_USER:-scme_ci_migrator}"
PG_MIGRATOR_PASSWORD="${SCME_CI_PG_MIGRATOR_PASSWORD:-scme_ci_migrator_password}"
PG_RUNTIME_USER="${SCME_CI_PG_RUNTIME_USER:-scme_ci_user}"
PG_RUNTIME_PASSWORD="${SCME_CI_PG_RUNTIME_PASSWORD:-scme_ci_password}"
PG_DB="${SCME_CI_PG_DB:-scme_ci_db}"
IP_FILE="${SCME_POSTGRES_IP_FILE:-/workspace/.scme-postgres-ip}"

if [[ ! "${CONTAINER_NAME}" =~ ^scme-[a-z0-9-]+$ ]]; then
  echo "ERROR: Container name must stay within the scme-* ephemeral CI prefix." >&2
  exit 1
fi

if [[ ! "${PG_MIGRATOR_USER}" =~ ^[a-z_][a-z0-9_]*$ || ! "${PG_RUNTIME_USER}" =~ ^[a-z_][a-z0-9_]*$ || ! "${PG_DB}" =~ ^[a-z_][a-z0-9_]*$ ]]; then
  echo "ERROR: Invalid ephemeral PostgreSQL identifier." >&2
  exit 1
fi

if [[ "${PG_MIGRATOR_USER}" == "${PG_RUNTIME_USER}" ]]; then
  echo "ERROR: Ephemeral migrator and runtime CI roles must remain distinct." >&2
  exit 1
fi

if [[ "${PG_MIGRATOR_PASSWORD}" == *"'"* || "${PG_RUNTIME_PASSWORD}" == *"'"* ]]; then
  echo "ERROR: Ephemeral CI test password contains unsupported single-quote character." >&2
  exit 1
fi

IP_DIR="$(dirname "${IP_FILE}")"
mkdir -p "${IP_DIR}"
TMP_IP_FILE="$(mktemp "${IP_DIR}/.scme-postgres-ip.XXXXXX")"
CONTAINER_STARTED=0

cleanup_on_exit() {
  local rc=$?
  rm -f "${TMP_IP_FILE}"
  if (( rc != 0 && CONTAINER_STARTED == 1 )); then
    docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true
  fi
  exit "${rc}"
}
trap cleanup_on_exit EXIT

docker run -d \
  --name "${CONTAINER_NAME}" \
  --network "${DOCKER_NETWORK}" \
  --network-alias "${CONTAINER_NAME}" \
  --network-alias postgres \
  -e "POSTGRES_USER=${PG_MIGRATOR_USER}" \
  -e "POSTGRES_PASSWORD=${PG_MIGRATOR_PASSWORD}" \
  -e "POSTGRES_DB=${PG_DB}" \
  "${PG_IMAGE}" >/dev/null

CONTAINER_STARTED=1

POSTGRES_IP="$(docker inspect \
  -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' \
  "${CONTAINER_NAME}")"

if [[ -z "${POSTGRES_IP}" || ! "${POSTGRES_IP}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
  echo "ERROR: Failed to resolve valid IPv4 address for ephemeral container '${CONTAINER_NAME}'." >&2
  exit 1
fi

printf '%s' "${POSTGRES_IP}" > "${TMP_IP_FILE}"
mv -f "${TMP_IP_FILE}" "${IP_FILE}"

READY=false
for _attempt in $(seq 1 60); do
  if docker exec "${CONTAINER_NAME}" \
    pg_isready -U "${PG_MIGRATOR_USER}" -d "${PG_DB}" >/dev/null 2>&1; then
    READY=true
    break
  fi
  sleep 2
done

if [[ "${READY}" != "true" ]]; then
  echo "ERROR: Ephemeral PostgreSQL 17 test container did not become ready within timeout." >&2
  exit 1
fi

docker exec "${CONTAINER_NAME}" psql -v ON_ERROR_STOP=1 \
  -U "${PG_MIGRATOR_USER}" -d "${PG_DB}" \
  -c "CREATE ROLE ${PG_RUNTIME_USER} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${PG_RUNTIME_PASSWORD}';" \
  -c "GRANT CONNECT ON DATABASE ${PG_DB} TO ${PG_RUNTIME_USER};" >/dev/null

echo "Ephemeral SCME PostgreSQL 17 test container '${CONTAINER_NAME}' initialized."
