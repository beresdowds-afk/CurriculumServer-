#!/usr/bin/env bash
# ==============================================================================
# SCME CI Validation — Step 2: Static, Security, Unit, Build & Manifest Checks
# ==============================================================================
# Strictly bounded to non-deploying SCME validation.
# NEVER pushes container images, mutates live cloud resources, or deploys.
# ==============================================================================

set -euo pipefail
set +x
umask 077

if [[ "${NODE_ENV:-}" == "production" || "${SCME_ENVIRONMENT:-}" == "PRODUCTION" || -n "${K_SERVICE:-}" ]]; then
  echo "ERROR: SCME validation step-2 is strictly prohibited in production or Cloud Run runtimes." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

MANIFEST="deploy/cloud-run/curriculum-scme-service.yaml"
if [[ ! -f "package-lock.json" ]]; then
  echo "ERROR: package-lock.json is required for reproducible validation." >&2
  exit 1
fi
if [[ ! -f "${MANIFEST}" ]]; then
  echo "ERROR: Authoritative SCME Cloud Run manifest '${MANIFEST}' not found." >&2
  exit 1
fi

export NODE_ENV="test"
export CONTROL_PLANE_SECRET="${CONTROL_PLANE_SECRET:-test-only-control-plane-context-key-32-chars}"

if [[ "${SCME_VALIDATION_SKIP_NPM_CI:-0}" != "1" ]]; then
  npm ci
fi

npm run typecheck
npx eslint apps/scme server/scme
npm run test:migrations:static

npx tsx --test \
  server/scme/*.test.ts \
  server/releasePipelineGovernance.test.ts \
  server/p3SecurityIntegrity.test.ts \
  server/db/databaseAdapters.test.ts \
  server/db/supabaseCompatibility.test.ts

rm -rf dist/scme dist/server.cjs dist/server-app dist/flow-app
npm run build:scme

test -f dist/scme/server.cjs
test -f dist/scme/server.cjs.map
test ! -e dist/server.cjs
test ! -e dist/server-app
test ! -e dist/flow-app

# Authoritative Dedicated Cloud SQL PG17 SCME Manifest Invariants (Zero Supabase Fallback)
grep -Fq 'run.googleapis.com/ingress: internal' "${MANIFEST}"
grep -Fq 'scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com' "${MANIFEST}"
grep -Fq 'cloud_sql_postgres' "${MANIFEST}"
grep -Fq 'SCME_DATABASE_NAME' "${MANIFEST}"
grep -Fq 'curriculum_scme' "${MANIFEST}"
grep -Fq 'run.googleapis.com/cloudsql-instances' "${MANIFEST}"
grep -Fq 'curriculum-scme-postgres-runtime-url' "${MANIFEST}"
grep -Fq 'verify-full' "${MANIFEST}"
grep -Fq 'curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key' "${MANIFEST}"

! grep -Fq 'supabase_postgres' "${MANIFEST}"
! grep -Fq 'supavisor_transaction' "${MANIFEST}"
! grep -Fq 'curriculum-postgres-runtime-url' "${MANIFEST}"
! grep -Fq 'MIGRATION_DATABASE_URL' "${MANIFEST}"
! grep -Fq 'AUDIT_SIGNING_KMS_KEY_VERSION' "${MANIFEST}"

echo "SCME validation checks passed."
