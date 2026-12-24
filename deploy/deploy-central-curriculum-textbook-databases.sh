#!/usr/bin/env bash
#
# deploy-central-curriculum-textbook-databases.sh
#
# RESTRICTED READ-ONLY DOMAIN VERIFICATION & DRY-RUN INSPECTION SCRIPT
# for the Central Curriculum Database and Central Textbook Database domains (PostgreSQL 17+).
#
# Governance Ownership Decision (Stage 1 PostgreSQL 17 Alignment):
#   - Overlapping shared platform database provisioning (schema creation, global migrations
#     001–086, runtime role grants/revocations, and NERDC baseline seeding) has been RETIRED
#     from this script in favour of the sole canonical shared platform provisioning authority:
#       deploy/provision-postgresql-databases.sh
#     executed exclusively through Google Cloud Build:
#       deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml
#     with CS-IIME, independent PIAM, and native Cloud Build human approval.
#   - Unsafe PGHOST/PGPASSWORD fallback has been REMOVED. An explicit MIGRATION_DATABASE_URL
#     (strictly isolated from runtime DATABASE_URL / RUNTIME_DATABASE_URL and rejecting
#     Supavisor transaction pooling on port 6543) is mandatory.
#   - Automatic production execution remains BLOCKED in the shell-script governance baseline
#     (`BLOCKED_UNTIL_OVERLAP_RESOLVED`) until all identified conflicts are formally closed.
#
# Supported Modes:
#   --mode=supabase-postgres (Default) Read-only dry-run/verification against Supabase
#                            PostgreSQL 17+ ($MIGRATION_DATABASE_URL on session/direct port 5432).
#   --mode=direct-postgres   Read-only dry-run/verification against a standard PostgreSQL 17+
#                            endpoint ($MIGRATION_DATABASE_URL).
#   --mode=cloudsql          Read-only dry-run/verification through Cloud SQL Auth Proxy using
#                            explicit $MIGRATION_DATABASE_URL (never raw PGHOST/PGPASSWORD fallback).
#
# Execution Modes:
#   --dry-run                (Default) Validate tools, environment, PostgreSQL 17+ connectivity,
#                            exact database identity, pending migration status, and 40-table domain
#                            Forced RLS/FK/index/HMAC invariants without mutating schema/data.
#   --verify-only            Explicit alias for read-only domain verification (zero mutations).
#   --apply                  RETIRED / BLOCKED — fails closed; use deploy/provision-postgresql-databases.sh.
#   --seed-nerdc-baseline    RETIRED / BLOCKED — fails closed; use deploy/provision-postgresql-databases.sh.
#   --expected-database=...  Fail fast unless connected current_database() matches this exact name.
#   --help                   Print usage.

set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
MIGRATIONS_DIR="${REPO_ROOT}/src/db/migrations"

MODE="${DEPLOY_DB_MODE:-supabase-postgres}"
ACTION="dry-run"
SEED_NERDC_BASELINE="false"
EXPECTED_DATABASE="${EXPECTED_DATABASE:-curriculum_platform}"
CLOUD_SQL_PROXY_PORT="${CLOUD_SQL_PROXY_PORT:-15433}"

PROXY_PID=""
TMP_FILES=()

cleanup() {
  if [[ -n "${PROXY_PID:-}" ]] && kill -0 "$PROXY_PID" >/dev/null 2>&1; then
    kill "$PROXY_PID" >/dev/null 2>&1 || true
    wait "$PROXY_PID" >/dev/null 2>&1 || true
  fi
  for f in "${TMP_FILES[@]:-}"; do
    [[ -e "$f" ]] && rm -f "$f" || true
  done
}
trap cleanup EXIT

usage() {
  sed -n '2,37p' "$0"
}

log() {
  printf '[%s] %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*"
}

die() {
  echo "FATAL: $*" >&2
  exit 1
}

redact_url() {
  local raw="$1"
  node -e "
    try {
      const u = new URL(process.argv[1]);
      const port = u.port ? ':' + u.port : '';
      const host = u.hostname || '(unix-socket)';
      const db = u.pathname ? u.pathname.replace(/^\//, '') : '';
      process.stdout.write(u.protocol + '//' + (u.username || '***') + ':***@' + host + port + '/' + db);
    } catch {
      process.stdout.write('<redacted-connection-string>');
    }
  " "$raw"
}

for arg in "$@"; do
  case "$arg" in
    --mode=*) MODE="${arg#*=}" ;;
    --apply) ACTION="apply" ;;
    --dry-run) ACTION="dry-run" ;;
    --verify-only) ACTION="verify-only" ;;
    --seed-nerdc-baseline) SEED_NERDC_BASELINE="true" ;;
    --expected-database=*) EXPECTED_DATABASE="${arg#*=}" ;;
    --help|-h) usage; exit 0 ;;
    *)
      echo "ERROR: Unknown argument: $arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$MODE" in
  supabase-postgres|direct-postgres|cloudsql|gcp-cloudsql) ;;
  *) die "Invalid --mode='$MODE'. Allowed values: supabase-postgres, direct-postgres, cloudsql, gcp-cloudsql." ;;
esac

# ---------------------------------------------------------------------------
# Fail-closed retirement of overlapping mutating provisioning responsibilities
# ---------------------------------------------------------------------------
if [[ "$ACTION" == "apply" || "$SEED_NERDC_BASELINE" == "true" ]]; then
  die "OVERLAPPING_PROVISIONING_RETIRED: Mutating operations (--apply / --seed-nerdc-baseline) have been retired from deploy/deploy-central-curriculum-textbook-databases.sh to prevent dual provisioning authority. Use the canonical deploy/provision-postgresql-databases.sh via Google Cloud Build (deploy/cloud-build/provision-postgresql-databases.cloudbuild.yaml) with CS-IIME, independent PIAM, and native human approval."
fi

# ---------------------------------------------------------------------------
# Step 1: Confirm required CLI tools, migrations inventory & credential hygiene
# ---------------------------------------------------------------------------
require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "Required tool not found in PATH: $1"
}

log "Step 1 — Checking required CLI tools and repository migration inventory (read-only mode: ${ACTION})"
require_cmd node
require_cmd npm
[[ -d "$MIGRATIONS_DIR" ]] || die "Migrations directory not found: $MIGRATIONS_DIR"
[[ -d "${REPO_ROOT}/node_modules" ]] || die "node_modules directory is missing. Run 'npm ci' first."

MIGRATION_COUNT="$(find "$MIGRATIONS_DIR" -maxdepth 1 -type f -name '[0-9][0-9][0-9]_*.sql' | wc -l | tr -d ' ')"
[[ "$MIGRATION_COUNT" -ge 86 ]] || die "Expected at least 86 ordered versioned migrations (001–086) in ${MIGRATIONS_DIR}, found ${MIGRATION_COUNT}."

if [[ "$MODE" == "cloudsql" || "$MODE" == "gcp-cloudsql" ]]; then
  if ! command -v cloud-sql-proxy >/dev/null 2>&1 && ! command -v cloud_sql_proxy >/dev/null 2>&1; then
    die "cloud-sql-proxy binary is required for --mode=${MODE}."
  fi
fi

# Validate CONTROL_PLANE_SECRET presence without leaking values
CONTROL_PLANE_SECRET_VAL="${CONTROL_PLANE_SECRET:-}"
if [[ ${#CONTROL_PLANE_SECRET_VAL} -lt 32 ]]; then
  die "CONTROL_PLANE_SECRET (32+ characters) is required and was not provided."
fi
if [[ "$CONTROL_PLANE_SECRET_VAL" == "default_insecure_secret" || "$CONTROL_PLANE_SECRET_VAL" == "dev_insecure_fallback_secret_curriculum_server_2026_secure" ]]; then
  die "Refusing to run against placeholder/insecure CONTROL_PLANE_SECRET."
fi

# ---------------------------------------------------------------------------
# Strict credential isolation: explicit MIGRATION_DATABASE_URL ONLY
# (PGHOST / PGPASSWORD fallback and runtime DATABASE_URL fallback are PROHIBITED)
# ---------------------------------------------------------------------------
validate_explicit_migration_url() {
  local migration_url="${MIGRATION_DATABASE_URL:-}"
  if [[ -z "$migration_url" ]]; then
    die "MIGRATION_DATABASE_URL must be explicitly set (PGHOST/PGPASSWORD fallback and runtime DATABASE_URL fallback are prohibited)."
  fi
  if [[ -n "${DATABASE_URL:-}" && "$migration_url" == "${DATABASE_URL}" ]]; then
    die "MIGRATION_DATABASE_URL must use separate credentials and must not match runtime DATABASE_URL."
  fi
  if [[ -n "${RUNTIME_DATABASE_URL:-}" && "$migration_url" == "${RUNTIME_DATABASE_URL}" ]]; then
    die "MIGRATION_DATABASE_URL must use separate credentials and must not match RUNTIME_DATABASE_URL."
  fi

  CHECK_URL="$migration_url" node -e "
    try {
      const u = new URL(process.env.CHECK_URL || '');
      const port = u.port ? Number(u.port) : 5432;
      const poolMode = (u.searchParams.get('pool_mode') || '').toLowerCase();
      const pgbouncer = (u.searchParams.get('pgbouncer') || '').toLowerCase();
      if (port === 6543 || poolMode === 'transaction' || pgbouncer === 'true') {
        console.error('FATAL: MIGRATION_DATABASE_URL cannot use Supavisor transaction pooling (port 6543 / pool_mode=transaction). Use direct or Supavisor session mode (port 5432).');
        process.exit(1);
      }
    } catch {
      console.error('FATAL: MIGRATION_DATABASE_URL is malformed.');
      process.exit(1);
    }
  "
}

resolve_target_url() {
  validate_explicit_migration_url

  if [[ "$MODE" == "supabase-postgres" || "$MODE" == "direct-postgres" ]]; then
    printf '%s' "$MIGRATION_DATABASE_URL"
    return 0
  fi

  # Cloud SQL read-only verification via Cloud SQL Auth Proxy (requires explicit MIGRATION_DATABASE_URL)
  local conn_name="${CLOUD_SQL_CONNECTION_NAME:-}"
  if [[ -z "$conn_name" && -n "${PROJECT_ID:-}" && -n "${REGION:-}" && -n "${CLOUD_SQL_INSTANCE:-}" ]]; then
    conn_name="${PROJECT_ID}:${REGION}:${CLOUD_SQL_INSTANCE}"
  fi
  [[ -n "$conn_name" ]] || die "CLOUD_SQL_CONNECTION_NAME (or PROJECT_ID, REGION, CLOUD_SQL_INSTANCE) is required in ${MODE} mode."

  local proxy_bin
  if command -v cloud-sql-proxy >/dev/null 2>&1; then
    proxy_bin="cloud-sql-proxy"
  else
    proxy_bin="cloud_sql_proxy"
  fi
  local proxy_log
  proxy_log="$(mktemp /tmp/central-db-proxy.XXXXXX)"
  TMP_FILES+=("$proxy_log")

  "$proxy_bin" "$conn_name" --port="$CLOUD_SQL_PROXY_PORT" >"$proxy_log" 2>&1 &
  PROXY_PID="$!"

  local attempts=0
  while (( attempts < 30 )); do
    if ! kill -0 "$PROXY_PID" >/dev/null 2>&1; then
      die "Cloud SQL Auth Proxy exited prematurely. Check IAM permissions and CLOUD_SQL_CONNECTION_NAME."
    fi
    if (echo >/dev/tcp/127.0.0.1/"$CLOUD_SQL_PROXY_PORT") >/dev/null 2>&1; then
      break
    fi
    attempts=$((attempts + 1))
    sleep 1
  done
  (( attempts < 30 )) || die "Timed out waiting for Cloud SQL Auth Proxy on 127.0.0.1:${CLOUD_SQL_PROXY_PORT}."

  # Route explicitly supplied MIGRATION_DATABASE_URL credentials through local proxy tunnel
  PROXY_PORT="$CLOUD_SQL_PROXY_PORT" TARGET_MIGRATION_URL="$MIGRATION_DATABASE_URL" node -e "
    const u = new URL(process.env.TARGET_MIGRATION_URL || '');
    u.hostname = '127.0.0.1';
    u.port = String(process.env.PROXY_PORT || '15433');
    u.searchParams.delete('host');
    u.searchParams.set('sslmode', 'disable');
    process.stdout.write(u.toString());
  "
}

run_sql() {
  local db_url="$1"
  local statement="$2"
  SQL_TARGET_URL="$db_url" SQL_STATEMENT="$statement" CLOUD_SQL_AUTH_PROXY_ACTIVE="${PROXY_PID:+1}" node --input-type=module <<'NODE'
import { existsSync, readFileSync } from 'node:fs';
import { Client } from 'pg';

const rawUrl = (process.env.SQL_TARGET_URL || '').trim();
const statement = process.env.SQL_STATEMENT || '';
const u = new URL(rawUrl);
const host = (u.hostname || u.searchParams.get('host') || '').toLowerCase();
const isUnixSocket = host.startsWith('/');
const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
const sslMode = (u.searchParams.get('sslmode') || process.env.PGSSLMODE || 'verify-full').toLowerCase();

let ssl;
if (isUnixSocket) {
  ssl = false;
} else if (sslMode === 'disable') {
  const proxyOk = process.env.CLOUD_SQL_AUTH_PROXY_ACTIVE === '1' && isLoopback;
  const disposableTestOk = isLoopback && process.env.NODE_ENV !== 'production' && (process.env.DATABASE_TEST_DISPOSABLE === '1' || process.env.TEST_DATABASE_SSLMODE === 'disable');
  if (!proxyOk && !disposableTestOk) {
    console.error('FATAL: sslmode=disable is strictly forbidden outside local Cloud SQL Auth Proxy loopback or disposable non-production test databases.');
    process.exit(1);
  }
  ssl = false;
} else {
  let ca;
  const inlinePem = (process.env.DATABASE_SSL_CA_CERT || '').trim();
  const rootCertPath = (process.env.PGSSLROOTCERT || '').trim();
  if (inlinePem) {
    ca = inlinePem.replace(/\\n/g, '\n');
    if (!ca.includes('-----BEGIN CERTIFICATE-----')) {
      console.error('FATAL: DATABASE_SSL_CA_CERT is malformed.');
      process.exit(1);
    }
  } else if (rootCertPath) {
    if (!existsSync(rootCertPath)) {
      console.error('FATAL: PGSSLROOTCERT file does not exist.');
      process.exit(1);
    }
    ca = readFileSync(rootCertPath, 'utf8');
    if (!ca.includes('-----BEGIN CERTIFICATE-----')) {
      console.error('FATAL: PGSSLROOTCERT file is malformed.');
      process.exit(1);
    }
  }
  ssl = {
    rejectUnauthorized: true,
    ...(isLoopback ? {} : { servername: host }),
    ...(ca ? { ca } : {})
  };
}

u.searchParams.delete('sslmode');
const client = new Client({
  connectionString: u.toString(),
  ssl,
  connectionTimeoutMillis: 10000
});
await client.connect();
try {
  const res = await client.query(statement);
  if (res.rows && res.rows.length > 0) {
    console.log(JSON.stringify(res.rows));
  }
} finally {
  await client.end();
}
NODE
}

TARGET_URL="$(resolve_target_url)"
SAFE_TARGET_LABEL="$(redact_url "$TARGET_URL")"

log "Step 2 — Validating PostgreSQL 17+ connectivity & target database identity (${SAFE_TARGET_LABEL})"

PRECHECK_JSON="$(run_sql "$TARGET_URL" "
  SELECT current_database() AS db_name,
         current_user AS db_user,
         (current_setting('server_version_num')::int / 10000) AS pg_major,
         pg_is_in_recovery() AS in_recovery
")" || die "Database connectivity check failed for ${SAFE_TARGET_LABEL}."

DB_CHECK_SUMMARY="$(node -e "
  const rows = JSON.parse(process.argv[1]);
  const r = rows[0] || {};
  console.log([r.db_name || '', r.db_user || '', r.pg_major || 0, String(r.in_recovery)].join('|'));
" "$PRECHECK_JSON")"

IFS='|' read -r ACTUAL_DB ACTUAL_USER ACTUAL_PG_MAJOR IN_RECOVERY <<< "$DB_CHECK_SUMMARY"

[[ -n "$ACTUAL_DB" ]] || die "Unable to verify connected current_database()."
if [[ -n "$EXPECTED_DATABASE" && "$ACTUAL_DB" != "$EXPECTED_DATABASE" ]]; then
  die "Target database mismatch! Connected to '${ACTUAL_DB}' but expected '${EXPECTED_DATABASE}'. Aborting to prevent silent DB switch."
fi
(( ACTUAL_PG_MAJOR >= 17 )) || die "PostgreSQL 17+ is required; connected server reported major version ${ACTUAL_PG_MAJOR}."

log "  Connected safely (read-only): database=${ACTUAL_DB} user=${ACTUAL_USER} pg_major=${ACTUAL_PG_MAJOR} in_recovery=${IN_RECOVERY} mode=${MODE}"

log "Step 3 — Read-only migration status inspection (zero mutations applied)"
MIGRATION_DATABASE_URL="$TARGET_URL" npm --prefix "$REPO_ROOT" run db:migrate:status

log "Step 4 — Read-only verification of 40 Central Curriculum & Textbook tables, FKs, indexes, Forced RLS, pgcrypto, and HMAC"
VERIFY_JSON="$(run_sql "$TARGET_URL" "
WITH required(table_name) AS (
  VALUES
    ('production.curriculum_countries'),
    ('production.curriculum_education_authorities'),
    ('production.curriculum_frameworks'),
    ('production.curriculum_education_levels'),
    ('production.curriculum_class_grades'),
    ('production.curriculum_subject_classifications'),
    ('production.curriculum_subjects'),
    ('production.curriculum_versions'),
    ('production.curriculum_version_subjects'),
    ('production.curriculum_themes'),
    ('production.curriculum_topics'),
    ('production.curriculum_subtopics'),
    ('production.curriculum_learning_objectives'),
    ('production.curriculum_standards'),
    ('production.curriculum_change_history'),
    ('central_curriculum.curriculum_source_documents'),
    ('central_curriculum.curriculum_competencies'),
    ('production.central_publishers'),
    ('production.central_authors'),
    ('production.central_textbooks'),
    ('production.central_textbook_contributors'),
    ('production.central_textbook_versions'),
    ('production.central_textbook_chapters'),
    ('production.central_textbook_sections'),
    ('production.central_textbook_content_blocks'),
    ('production.central_textbook_objective_mappings'),
    ('production.central_textbook_media_assets'),
    ('production.central_textbook_citations'),
    ('production.central_textbook_editorial_reviews'),
    ('production.central_textbook_coverage_manifests'),
    ('production.central_textbook_generation_jobs'),
    ('central_textbooks.textbook_illustrations'),
    ('central_textbooks.textbook_glossaries'),
    ('central_textbooks.textbook_validation_reports'),
    ('central_textbooks.textbook_revisions'),
    ('production.instance_question_categories'),
    ('production.instance_question_bank_items'),
    ('production.instance_assessment_blueprints'),
    ('production.instance_exam_configurations'),
    ('production.instance_assessment_records')
),
checked AS (
  SELECT
    r.table_name,
    c.oid IS NOT NULL AS exists_ok,
    coalesce(c.relrowsecurity, false) AS rls_ok,
    coalesce(c.relforcerowsecurity, false) AS force_rls_ok
  FROM required r
  LEFT JOIN pg_namespace n ON n.nspname = split_part(r.table_name, '.', 1)
  LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = split_part(r.table_name, '.', 2)
)
SELECT
  (SELECT count(*) FROM checked WHERE exists_ok) AS tables_present,
  (SELECT count(*) FROM required) AS tables_expected,
  (SELECT count(*) FROM checked WHERE rls_ok AND force_rls_ok) AS tables_rls_forced,
  (SELECT count(*) FROM control_plane.schema_migrations WHERE status = 'applied') AS migrations_applied,
  (SELECT count(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE c.contype = 'f' AND n.nspname IN ('production', 'central_curriculum', 'central_textbooks')) AS fk_count,
  (SELECT count(*) FROM pg_indexes
    WHERE schemaname IN ('production', 'central_curriculum', 'central_textbooks')) AS index_count,
  EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgcrypto') AS pgcrypto_installed,
  production.pgcrypto_hmac_available() AS pgcrypto_hmac_ok,
  production.authorization_context_key_configured() AS hmac_key_configured
")"

VERIFY_SUMMARY="$(node -e "
  const r = JSON.parse(process.argv[1])[0] || {};
  console.log(JSON.stringify(r));
  if (Number(r.tables_present) !== Number(r.tables_expected) || Number(r.tables_rls_forced) !== Number(r.tables_expected)) {
    process.exit(1);
  }
  if (!r.pgcrypto_installed || !r.pgcrypto_hmac_ok || !r.hmac_key_configured) {
    process.exit(2);
  }
" "$VERIFY_JSON")" || die "Read-only domain Schema/RLS/pgcrypto/HMAC verification failed: ${VERIFY_JSON}"

log "READ-ONLY VERIFICATION SUMMARY (non-sensitive): database=${ACTUAL_DB} pg_major=${ACTUAL_PG_MAJOR} mode=${MODE} action=${ACTION} no_mutations_applied=true result=${VERIFY_SUMMARY}"
