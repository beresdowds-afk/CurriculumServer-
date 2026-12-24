#!/usr/bin/env bash
# ==============================================================================
# SCME CI Validation — Step 2 Checked Validator (Strictly Read-Only)
# ==============================================================================
# Genuinely validates `.scme-validation/step-2.sh` and the referenced SCME Cloud
# Run manifest without executing installs, builds, or mutating workspace files.
# ==============================================================================

set -euo pipefail
set +x

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TARGET_SCRIPT="${SCRIPT_DIR}/step-2.sh"
MANIFEST="${REPO_ROOT}/deploy/cloud-run/curriculum-scme-service.yaml"

fail() {
  echo "STEP-2 VALIDATION FAILED: $1" >&2
  exit 1
}

[[ -f "${TARGET_SCRIPT}" && -r "${TARGET_SCRIPT}" ]] || fail "Target script '${TARGET_SCRIPT}' is missing or unreadable."
[[ -x "${TARGET_SCRIPT}" ]] || fail "Target script '${TARGET_SCRIPT}' must have executable permission bit set."

first_line="$(head -n 1 "${TARGET_SCRIPT}")"
[[ "${first_line}" == "#!/usr/bin/env bash" ]] || fail "Missing required shebang '#!/usr/bin/env bash'."

grep -Eq '^set -euo pipefail$' "${TARGET_SCRIPT}" || fail "Missing strict mode 'set -euo pipefail'."
grep -Eq '^set \+x$' "${TARGET_SCRIPT}" || fail "Missing 'set +x' secret-trace prevention."

bash -n "${TARGET_SCRIPT}" || fail "Bash syntax validation failed for '${TARGET_SCRIPT}'."

# Reject unescaped Cloud Build double-dollar placeholders in standalone shell scripts
if grep -En '\$\$(\(|[A-Za-z_{])' "${TARGET_SCRIPT}" >/dev/null; then
  fail "Unescaped Cloud Build '\$\$' placeholder syntax detected in '${TARGET_SCRIPT}'."
fi

# Verify non-production boundary guard
grep -Fq 'NODE_ENV:-' "${TARGET_SCRIPT}" || fail "Missing NODE_ENV=production rejection guard."
grep -Fq 'SCME_ENVIRONMENT:-' "${TARGET_SCRIPT}" || fail "Missing SCME_ENVIRONMENT=PRODUCTION rejection guard."

# Verify step-2.sh enforces authoritative Cloud SQL PG17 SCME manifest checks (not stale Supabase checks)
grep -Fq "grep -Fq 'cloud_sql_postgres'" "${TARGET_SCRIPT}" || fail "step-2.sh must assert 'cloud_sql_postgres' in SCME manifest."
grep -Fq "grep -Fq 'curriculum_scme'" "${TARGET_SCRIPT}" || fail "step-2.sh must assert 'curriculum_scme' in SCME manifest."
grep -Fq "grep -Fq 'run.googleapis.com/cloudsql-instances'" "${TARGET_SCRIPT}" || fail "step-2.sh must assert 'run.googleapis.com/cloudsql-instances' in SCME manifest."
grep -Fq "! grep -Fq 'supabase_postgres'" "${TARGET_SCRIPT}" || fail "step-2.sh must forbid 'supabase_postgres' in SCME manifest."
grep -Fq "! grep -Fq 'supavisor_transaction'" "${TARGET_SCRIPT}" || fail "step-2.sh must forbid 'supavisor_transaction' in SCME manifest."

# Reject secret tracing or any production deployment / mutation commands
if grep -Eiq '(^|[[:space:]])set[[:space:]]+-[a-z]*x|set[[:space:]]+-o[[:space:]]+xtrace' "${TARGET_SCRIPT}"; then
  fail "Shell xtrace ('set -x') is prohibited to prevent credential exposure."
fi
if grep -Eiq 'gcloud[[:space:]]+(run[[:space:]]+deploy|iam|secrets|sql|builds[[:space:]]+submit)|docker[[:space:]]+push' "${TARGET_SCRIPT}"; then
  fail "Production deployment or cloud mutation command detected in validation script."
fi

# Read-only verification that the referenced SCME manifest itself satisfies the authoritative invariants
[[ -f "${MANIFEST}" ]] || fail "Referenced SCME manifest '${MANIFEST}' not found."
grep -Fq 'run.googleapis.com/ingress: internal' "${MANIFEST}" || fail "SCME manifest missing internal-only ingress."
grep -Fq 'scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com' "${MANIFEST}" || fail "SCME manifest missing canonical scme-runtime SA."
grep -Fq 'cloud_sql_postgres' "${MANIFEST}" || fail "SCME manifest missing cloud_sql_postgres provider."
grep -Fq 'curriculum_scme' "${MANIFEST}" || fail "SCME manifest missing dedicated curriculum_scme database."
grep -Fq 'run.googleapis.com/cloudsql-instances' "${MANIFEST}" || fail "SCME manifest missing cloudsql-instances annotation."
! grep -Fq 'supabase_postgres' "${MANIFEST}" || fail "SCME manifest must not reference supabase_postgres."
! grep -Fq 'MIGRATION_DATABASE_URL' "${MANIFEST}" || fail "SCME manifest must not attach MIGRATION_DATABASE_URL."
! grep -Fq 'AUDIT_SIGNING_KMS_KEY_VERSION' "${MANIFEST}" || fail "SCME manifest must not attach AUDIT_SIGNING_KMS_KEY_VERSION."

echo "PASS: .scme-validation/step-2.sh and curriculum-scme-service.yaml passed all read-only governance, syntax, and manifest checks."
