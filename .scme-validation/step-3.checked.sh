#!/usr/bin/env bash
# ==============================================================================
# SCME CI Validation — Step 3 Checked Validator (Strictly Read-Only)
# ==============================================================================
# Genuinely validates `.scme-validation/step-3.sh` without executing migrations
# or connecting to any database.
# ==============================================================================

set -euo pipefail
set +x

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_SCRIPT="${SCRIPT_DIR}/step-3.sh"

fail() {
  echo "STEP-3 VALIDATION FAILED: $1" >&2
  exit 1
}

[[ -f "${TARGET_SCRIPT}" && -r "${TARGET_SCRIPT}" ]] || fail "Target script '${TARGET_SCRIPT}' is missing or unreadable."
[[ -x "${TARGET_SCRIPT}" ]] || fail "Target script '${TARGET_SCRIPT}' must have executable permission bit set."

first_line="$(head -n 1 "${TARGET_SCRIPT}")"
[[ "${first_line}" == "#!/usr/bin/env bash" ]] || fail "Missing required shebang '#!/usr/bin/env bash'."

grep -Eq '^set -euo pipefail$' "${TARGET_SCRIPT}" || fail "Missing strict mode 'set -euo pipefail'."
grep -Eq '^set \+x$' "${TARGET_SCRIPT}" || fail "Missing 'set +x' secret-trace prevention."
grep -Eq '^umask 077$' "${TARGET_SCRIPT}" || fail "Missing restrictive 'umask 077'."

bash -n "${TARGET_SCRIPT}" || fail "Bash syntax validation failed for '${TARGET_SCRIPT}'."

# Reject unescaped Cloud Build double-dollar placeholders in standalone shell scripts
if grep -En '\$\$(\(|[A-Za-z_{])' "${TARGET_SCRIPT}" >/dev/null; then
  fail "Unescaped Cloud Build '\$\$' placeholder syntax detected in '${TARGET_SCRIPT}'."
fi

# Verify fail-closed ephemeral CI boundary & private-IP-only database guards
grep -Fq 'SCME_VALIDATION_EPHEMERAL_CI' "${TARGET_SCRIPT}" || fail "Missing explicit SCME_VALIDATION_EPHEMERAL_CI fail-closed guard."
grep -Fq 'NODE_ENV:-' "${TARGET_SCRIPT}" || fail "Missing NODE_ENV=production rejection guard."
grep -Fq 'SCME_ENVIRONMENT:-' "${TARGET_SCRIPT}" || fail "Missing SCME_ENVIRONMENT=PRODUCTION rejection guard."
grep -Fq 'is_private_or_loopback_ipv4' "${TARGET_SCRIPT}" || fail "Missing RFC1918/loopback private IPv4 enforcement for ephemeral DB host."
grep -Fq 'DATABASE_PROVIDER="standard_postgres"' "${TARGET_SCRIPT}" || fail "Missing explicit ephemeral standard_postgres provider binding."
grep -Fq 'MIGRATION_DATABASE_URL}" == "${DATABASE_URL}' "${TARGET_SCRIPT}" || fail "Missing distinct MIGRATION_DATABASE_URL vs DATABASE_URL credential separation check."

# Reject secret tracing, secret printing, or any production deployment / mutation commands
if grep -Eiq '(^|[[:space:]])set[[:space:]]+-[a-z]*x|set[[:space:]]+-o[[:space:]]+xtrace' "${TARGET_SCRIPT}"; then
  fail "Shell xtrace ('set -x') is prohibited to prevent credential exposure."
fi
if grep -Eiq '(echo|printf).*(\$\{?(DATABASE_URL|MIGRATION_DATABASE_URL|PG_MIGRATOR_PASSWORD|PG_RUNTIME_PASSWORD|CONTROL_PLANE_SECRET))' "${TARGET_SCRIPT}"; then
  fail "Potential credential exposure detected in echo/printf statement."
fi
if grep -Eiq 'gcloud[[:space:]]+(run[[:space:]]+deploy|iam|secrets|sql|builds[[:space:]]+submit)|docker[[:space:]]+push' "${TARGET_SCRIPT}"; then
  fail "Production deployment or cloud mutation command detected in validation script."
fi

echo "PASS: .scme-validation/step-3.sh passed all read-only governance, syntax, secret-safety, and fail-closed boundary checks."
