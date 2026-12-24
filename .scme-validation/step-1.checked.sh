#!/usr/bin/env bash
# ==============================================================================
# SCME CI Validation — Step 1 Checked Validator (Strictly Read-Only)
# ==============================================================================
# Genuinely validates `.scme-validation/step-1.sh` without executing Docker,
# PostgreSQL, or any mutating operation.
# ==============================================================================

set -euo pipefail
set +x

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_SCRIPT="${SCRIPT_DIR}/step-1.sh"

fail() {
  echo "STEP-1 VALIDATION FAILED: $1" >&2
  exit 1
}

[[ -f "${TARGET_SCRIPT}" && -r "${TARGET_SCRIPT}" ]] || fail "Target script '${TARGET_SCRIPT}' is missing or unreadable."
[[ -x "${TARGET_SCRIPT}" ]] || fail "Target script '${TARGET_SCRIPT}' must have executable permission bit set."

first_line="$(head -n 1 "${TARGET_SCRIPT}")"
[[ "${first_line}" == "#!/usr/bin/env bash" ]] || fail "Missing required shebang '#!/usr/bin/env bash'."

grep -Eq '^set -euo pipefail$' "${TARGET_SCRIPT}" || fail "Missing strict mode 'set -euo pipefail'."
grep -Eq '^set \+x$' "${TARGET_SCRIPT}" || fail "Missing 'set +x' secret-trace prevention."
grep -Eq '^umask 077$' "${TARGET_SCRIPT}" || fail "Missing restrictive 'umask 077' for temporary files."

bash -n "${TARGET_SCRIPT}" || fail "Bash syntax validation failed for '${TARGET_SCRIPT}'."

# Reject unescaped Cloud Build double-dollar placeholders in standalone shell scripts
if grep -En '\$\$(\(|[A-Za-z_{])' "${TARGET_SCRIPT}" >/dev/null; then
  fail "Unescaped Cloud Build '\$\$' placeholder syntax detected in '${TARGET_SCRIPT}'."
fi

# Verify fail-closed ephemeral CI boundary guards
grep -Fq 'SCME_VALIDATION_EPHEMERAL_CI' "${TARGET_SCRIPT}" || fail "Missing explicit SCME_VALIDATION_EPHEMERAL_CI fail-closed guard."
grep -Fq 'NODE_ENV:-' "${TARGET_SCRIPT}" || fail "Missing NODE_ENV=production rejection guard."
grep -Fq 'SCME_ENVIRONMENT:-' "${TARGET_SCRIPT}" || fail "Missing SCME_ENVIRONMENT=PRODUCTION rejection guard."

# Verify temp file + cleanup trap + least-privilege non-superuser CI DB role
grep -Fq 'mktemp' "${TARGET_SCRIPT}" || fail "Missing safe mktemp temporary file handling."
grep -Fq 'trap cleanup_on_exit EXIT' "${TARGET_SCRIPT}" || fail "Missing EXIT cleanup trap."
grep -Fq 'NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS' "${TARGET_SCRIPT}" || fail "CI runtime DB role must enforce NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS."

# Reject secret tracing or any production deployment / mutation commands
if grep -Eiq '(^|[[:space:]])set[[:space:]]+-[a-z]*x|set[[:space:]]+-o[[:space:]]+xtrace' "${TARGET_SCRIPT}"; then
  fail "Shell xtrace ('set -x') is prohibited to prevent credential exposure."
fi
if grep -Eiq 'gcloud[[:space:]]+(run[[:space:]]+deploy|iam|secrets|sql|builds[[:space:]]+submit)|docker[[:space:]]+push' "${TARGET_SCRIPT}"; then
  fail "Production deployment or cloud mutation command detected in validation script."
fi

echo "PASS: .scme-validation/step-1.sh passed all read-only governance, syntax, and fail-closed boundary checks."
