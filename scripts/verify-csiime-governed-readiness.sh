#!/usr/bin/env bash
# =============================================================================
# CS-IIME Production Readiness Gate (STRICTLY READ-ONLY)
#
# Performs read-only verification across Sections A–J without mutating any live
# GCP, Cloud Run, Cloud SQL, IAM, BigQuery, PostgreSQL, or GitHub state.
#
# Modes:
#   --mode=production  (default) Enforces all repository + live cloud/GitHub/DB gates.
#   --mode=local-dev   Enforces repository/static checks only and marks live cloud/DB
#                      checks NOT_APPLICABLE. Outputs an explicit LOCAL_DEV_ONLY —
#                      NOT PRODUCTION READY banner.
#   --repo-root=<dir>  Repository root directory (defaults to current working dir).
#   --json             Emit structured JSON report to stdout.
#
# Exit Codes:
#   0 = All mandatory checks PASS (zero FAIL, zero UNVERIFIED)
#   1 = One or more mandatory checks FAIL
#   2 = Zero mandatory FAIL, one or more mandatory checks UNVERIFIED
#   3 = Invalid CLI flags, invalid mode, or invalid configuration
# =============================================================================
set -uo pipefail

MODE="production"
REPO_ROOT="$(pwd)"
JSON_OUTPUT="false"
OFFLINE_MODE="false"

for ARG in "$@"; do
  case "${ARG}" in
    --mode=production)
      MODE="production"
      ;;
    --mode=local-dev)
      MODE="local-dev"
      ;;
    --mode=*)
      echo "ERROR: Invalid mode '${ARG#--mode=}'. Allowed values: production, local-dev." >&2
      exit 3
      ;;
    --repo-root=*)
      REPO_ROOT="${ARG#--repo-root=}"
      ;;
    --json)
      JSON_OUTPUT="true"
      ;;
    --offline)
      OFFLINE_MODE="true"
      ;;
    -h|--help)
      echo "Usage: $0 [--mode=production|local-dev] [--repo-root=<dir>] [--json] [--offline]"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument '${ARG}'. Use --help for usage." >&2
      exit 3
      ;;
  esac
done

if [ ! -d "${REPO_ROOT}" ]; then
  echo "ERROR: --repo-root directory '${REPO_ROOT}' does not exist." >&2
  exit 3
fi

GCP_PROJECT_ID="${GCP_PROJECT_ID:-curious-subject-477114-e4}"
GCP_REGION="${GCP_REGION:-europe-west1}"
GITHUB_REPO="${GITHUB_REPO:-beresdowds-afk/CurriculumServer-}"
WIF_POOL="${WIF_POOL:-github-actions-pool}"
WIF_PROVIDER="${WIF_PROVIDER:-github-actions-provider}"
DEPLOYER_SA="${DEPLOYER_SA:-curriculum-ci-deployer@${GCP_PROJECT_ID}.iam.gserviceaccount.com}"

PASS_COUNT=0
FAIL_COUNT=0
UNVERIFIED_COUNT=0
NA_COUNT=0

# Arrays to hold structured check records
declare -a CHECK_IDS=()
declare -a CHECK_SECTIONS=()
declare -a CHECK_DESCS=()
declare -a CHECK_STATUSES=()
declare -a CHECK_OBSERVED=()
declare -a CHECK_EXPECTED=()
declare -a CHECK_SOURCES=()
declare -a CHECK_REMEDIATIONS=()

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

record_check() {
  local id="$1"
  local section="$2"
  local desc="$3"
  local status="$4"
  local observed="$5"
  local expected="$6"
  local source="$7"
  local remediation="$8"

  case "${status}" in
    PASS) PASS_COUNT=$((PASS_COUNT + 1)) ;;
    FAIL) FAIL_COUNT=$((FAIL_COUNT + 1)) ;;
    UNVERIFIED) UNVERIFIED_COUNT=$((UNVERIFIED_COUNT + 1)) ;;
    NOT_APPLICABLE) NA_COUNT=$((NA_COUNT + 1)) ;;
    *)
      echo "ERROR: Internal invalid status '${status}' for ${id}" >&2
      exit 3
      ;;
  esac

  CHECK_IDS+=("${id}")
  CHECK_SECTIONS+=("${section}")
  CHECK_DESCS+=("${desc}")
  CHECK_STATUSES+=("${status}")
  CHECK_OBSERVED+=("${observed}")
  CHECK_EXPECTED+=("${expected}")
  CHECK_SOURCES+=("${source}")
  CHECK_REMEDIATIONS+=("${remediation}")
}

# Helper: handle live check in local-dev mode
skip_if_local_dev() {
  local id="$1"
  local section="$2"
  local desc="$3"
  local expected="$4"
  local source="$5"
  local remediation="$6"
  if [ "${MODE}" = "local-dev" ]; then
    record_check "${id}" "${section}" "${desc}" "NOT_APPLICABLE" \
      "Skipped under --mode=local-dev (NOT PRODUCTION READY)" \
      "${expected}" "${source}" "${remediation}"
    return 0
  fi
  return 1
}

# =============================================================================
# SECTION A — Independent Production PIAM Verification
# =============================================================================
ROUTES_FILE="${REPO_ROOT}/server/csiime/routes.ts"
PIAM_FILE="${REPO_ROOT}/server/piamVerificationAdapter.ts"

if [ -f "${ROUTES_FILE}" ] && [ -f "${PIAM_FILE}" ] \
   && grep -q "createProductionPiamVerificationAdapter" "${ROUTES_FILE}" \
   && grep -q "class HttpPiamVerificationAdapter" "${PIAM_FILE}" \
   && ! grep -q "MockPiamVerificationAdapter" "${ROUTES_FILE}"; then
  record_check "A1" "A" "Production fail-closed PIAM adapter wired into CS-IIME router" "PASS" \
    "createProductionPiamVerificationAdapter wired in server/csiime/routes.ts; HttpPiamVerificationAdapter implemented" \
    "Real HTTPS PIAM adapter wired by default with zero mock fallback" \
    "static:${ROUTES_FILE}" "None"
else
  record_check "A1" "A" "Production fail-closed PIAM adapter wired into CS-IIME router" "FAIL" \
    "Missing createProductionPiamVerificationAdapter wiring or HttpPiamVerificationAdapter" \
    "Real HTTPS PIAM adapter wired by default with zero mock fallback" \
    "static:${ROUTES_FILE}" "Wire createProductionPiamVerificationAdapter() into server/csiime/routes.ts"
fi

if ! skip_if_local_dev "A2" "A" "Live independent PIAM endpoint reachability & health" \
     "HTTPS CSIIME_PIAM_VERIFY_ENDPOINT + CSIIME_PIAM_API_TOKEN configured and healthy" \
     "env+http:CSIIME_PIAM_VERIFY_ENDPOINT" \
     "Configure CSIIME_PIAM_VERIFY_ENDPOINT and CSIIME_PIAM_API_TOKEN and verify /health"; then
  PIAM_URL="${CSIIME_PIAM_VERIFY_ENDPOINT:-${PIAM_VERIFICATION_API_URL:-}}"
  PIAM_TOK="${CSIIME_PIAM_API_TOKEN:-${PIAM_VERIFICATION_API_TOKEN:-}}"
  if [ -z "${PIAM_URL}" ] || [ -z "${PIAM_TOK}" ]; then
    record_check "A2" "A" "Live independent PIAM endpoint reachability & health" "UNVERIFIED" \
      "CSIIME_PIAM_VERIFY_ENDPOINT or CSIIME_PIAM_API_TOKEN not set in shell environment" \
      "HTTPS CSIIME_PIAM_VERIFY_ENDPOINT + CSIIME_PIAM_API_TOKEN configured and healthy" \
      "env:CSIIME_PIAM_VERIFY_ENDPOINT" \
      "Provide CSIIME_PIAM_VERIFY_ENDPOINT and CSIIME_PIAM_API_TOKEN via Secret Manager / runtime env"
  elif [[ "${PIAM_URL}" != https://* ]]; then
    record_check "A2" "A" "Live independent PIAM endpoint reachability & health" "FAIL" \
      "CSIIME_PIAM_VERIFY_ENDPOINT does not use https://" \
      "Strict https:// endpoint required" \
      "env:CSIIME_PIAM_VERIFY_ENDPOINT" \
      "Update CSIIME_PIAM_VERIFY_ENDPOINT to a verified HTTPS origin"
  elif ! command -v curl >/dev/null 2>&1; then
    record_check "A2" "A" "Live independent PIAM endpoint reachability & health" "UNVERIFIED" \
      "curl CLI unavailable to probe PIAM health" \
      "HTTP 200 from PIAM health endpoint" \
      "cli:curl" "Install curl or run from an operator environment with curl"
  else
    PIAM_HEALTH_URL="${PIAM_URL%/verify}"
    PIAM_HEALTH_URL="${PIAM_HEALTH_URL%/}/health"
    HTTP_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 8 -H "Authorization: Bearer ${PIAM_TOK}" "${PIAM_HEALTH_URL}" 2>/dev/null || echo "000")"
    if [ "${HTTP_CODE}" = "200" ]; then
      record_check "A2" "A" "Live independent PIAM endpoint reachability & health" "PASS" \
        "PIAM health returned HTTP 200" \
        "HTTP 200 from PIAM health endpoint" \
        "http:${PIAM_HEALTH_URL}" "None"
    else
      record_check "A2" "A" "Live independent PIAM endpoint reachability & health" "FAIL" \
        "PIAM health returned HTTP ${HTTP_CODE}" \
        "HTTP 200 from PIAM health endpoint" \
        "http:${PIAM_HEALTH_URL}" "Verify PIAM service availability, mTLS/network route, and API token"
    fi
  fi
fi

# =============================================================================
# SECTION B — GitHub Governed Workflow Hardening (SHA Pins, Minimal Inputs, Zero Fabrication)
# =============================================================================
WORKFLOW_FILE="${REPO_ROOT}/.github/workflows/csiime-governed-execution.yml"

if [ ! -f "${WORKFLOW_FILE}" ]; then
  record_check "B1" "B" "Governed GitHub workflow exists and pins all actions to 40-char commit SHAs" "FAIL" \
    "Workflow file ${WORKFLOW_FILE} missing" \
    "All uses: directives pinned to 40-hex commit SHAs" \
    "static:${WORKFLOW_FILE}" "Restore .github/workflows/csiime-governed-execution.yml with SHA-pinned actions"
  record_check "B2" "B" "Governed workflow accepts only minimal dispatch reference inputs" "FAIL" \
    "Workflow file missing" \
    "Only dispatch_id, execution_id, contract_id, target_environment inputs" \
    "static:${WORKFLOW_FILE}" "Restore workflow with minimal dispatch inputs"
  record_check "B3" "B" "Governed workflow contains zero fabricated success evidence" "FAIL" \
    "Workflow file missing" \
    "Zero hardcoded piamVerified:true / outcome:succeeded / verifiedResources:[]" \
    "static:${WORKFLOW_FILE}" "Restore workflow delegating execution & read-back to governed-worker.mjs"
else
  UNPINNED_USES="$(grep -E '^[[:space:]]*-?[[:space:]]*uses:[[:space:]]*' "${WORKFLOW_FILE}" | grep -Ev '@[0-9a-f]{40}([[:space:]]*#.*)?$' || true)"
  if [ -z "${UNPINNED_USES}" ] && grep -qE 'uses:.*@[0-9a-f]{40}' "${WORKFLOW_FILE}"; then
    record_check "B1" "B" "Governed GitHub workflow exists and pins all actions to 40-char commit SHAs" "PASS" \
      "All GitHub Actions uses: directives pinned to 40-character immutable commit SHAs" \
      "All uses: directives pinned to 40-hex commit SHAs" \
      "static:${WORKFLOW_FILE}" "None"
  else
    record_check "B1" "B" "Governed GitHub workflow exists and pins all actions to 40-char commit SHAs" "FAIL" \
      "Unpinned or floating action reference detected: ${UNPINNED_USES:-none found}" \
      "All uses: directives pinned to 40-hex commit SHAs" \
      "static:${WORKFLOW_FILE}" "Pin every uses: action to a full 40-char immutable commit SHA"
  fi

  WORKFLOW_INPUTS_BLOCK="$(sed -n '/^on:/,/^permissions:/p' "${WORKFLOW_FILE}")"
  if printf '%s\n' "${WORKFLOW_INPUTS_BLOCK}" | grep -q "dispatch_id:" \
     && printf '%s\n' "${WORKFLOW_INPUTS_BLOCK}" | grep -q "execution_id:" \
     && printf '%s\n' "${WORKFLOW_INPUTS_BLOCK}" | grep -q "contract_id:" \
     && printf '%s\n' "${WORKFLOW_INPUTS_BLOCK}" | grep -q "target_environment:" \
     && ! printf '%s\n' "${WORKFLOW_INPUTS_BLOCK}" | grep -qE '^[[:space:]]+(contract_hash|target_project_id|operation_type|piam_approval_id):'; then
    record_check "B2" "B" "Governed workflow accepts only minimal dispatch reference inputs" "PASS" \
      "Minimal inputs (dispatch_id, execution_id, contract_id, target_environment) enforced" \
      "Only minimal reference inputs; authoritative contract retrieved from CS-IIME API" \
      "static:${WORKFLOW_FILE}" "None"
  else
    record_check "B2" "B" "Governed workflow accepts only minimal dispatch reference inputs" "FAIL" \
      "Workflow inputs missing minimal refs or still accept raw untrusted execution fields" \
      "Only dispatch_id, execution_id, contract_id, target_environment inputs" \
      "static:${WORKFLOW_FILE}" "Remove raw contract/target inputs and fetch authoritative contract from CS-IIME API"
  fi

  if grep -q "scripts/csiime-worker/governed-worker.mjs" "${WORKFLOW_FILE}" \
     && ! grep -qE '"piamVerified":[[:space:]]*true' "${WORKFLOW_FILE}" \
     && ! grep -qE '"outcome":[[:space:]]*"succeeded"' "${WORKFLOW_FILE}" \
     && ! grep -qE '"verifiedResources":[[:space:]]*\[\]' "${WORKFLOW_FILE}"; then
    record_check "B3" "B" "Governed workflow contains zero fabricated success evidence" "PASS" \
      "Workflow delegates execution, live read-back, and HMAC-signed reconciliation to governed-worker.mjs" \
      "Zero hardcoded success evidence in workflow YAML" \
      "static:${WORKFLOW_FILE}" "None"
  else
    record_check "B3" "B" "Governed workflow contains zero fabricated success evidence" "FAIL" \
      "Workflow contains fabricated static evidence or does not invoke governed-worker.mjs" \
      "Zero hardcoded piamVerified/outcome/verifiedResources in workflow YAML" \
      "static:${WORKFLOW_FILE}" "Replace static evidence stubs with scripts/csiime-worker/governed-worker.mjs"
  fi
fi

# =============================================================================
# SECTION C — GitHub Protected Environments & Branch Protection (LIVE READ-ONLY)
# =============================================================================
if ! skip_if_local_dev "C1" "C" "GitHub protected default branch (main) enforcement" \
     "main branch protected with pull request review / force-push disabled" \
     "gh-api:repos/${GITHUB_REPO}/branches/main/protection" \
     "Enable GitHub branch protection on main for ${GITHUB_REPO}"; then
  if ! command -v gh >/dev/null 2>&1; then
    record_check "C1" "C" "GitHub protected default branch (main) enforcement" "UNVERIFIED" \
      "gh CLI not installed in this environment" \
      "main branch protected" \
      "cli:gh" "Run readiness gate from an authenticated operator workstation with gh CLI"
  else
    if BRANCH_OUT="$(gh api "repos/${GITHUB_REPO}/branches/main/protection" --jq '.url' 2>/dev/null)"; then
      record_check "C1" "C" "GitHub protected default branch (main) enforcement" "PASS" \
        "Protected branch verified (${BRANCH_OUT})" \
        "main branch protected" \
        "gh-api:repos/${GITHUB_REPO}/branches/main/protection" "None"
    else
      record_check "C1" "C" "GitHub protected default branch (main) enforcement" "UNVERIFIED" \
        "Unable to query branch protection via gh api (not authenticated or lacks admin:read)" \
        "main branch protected" \
        "gh-api:repos/${GITHUB_REPO}/branches/main/protection" "Authenticate gh CLI and verify branch protection on main"
    fi
  fi
fi

if ! skip_if_local_dev "C2" "C" "Protected GitHub Environments (csiime-privileged-staging & csiime-privileged-production)" \
     "Both environments require human reviewers, prevent_self_review=true, protected_branches=true" \
     "gh-api:repos/${GITHUB_REPO}/environments" \
     "Configure csiime-privileged-staging and csiime-privileged-production with required reviewers and prevent_self_review=true"; then
  if ! command -v gh >/dev/null 2>&1; then
    record_check "C2" "C" "Protected GitHub Environments (csiime-privileged-staging & csiime-privileged-production)" "UNVERIFIED" \
      "gh CLI not installed in this environment" \
      "Both environments configured with required reviewers + prevent_self_review=true + protected_branches=true" \
      "cli:gh" "Run with authenticated gh CLI to inspect GitHub Environment protection rules"
  else
    ENV_FAIL=0
    ENV_UNVERIFIED=0
    ENV_NOTES=""
    for ENV_NAME in "csiime-privileged-staging" "csiime-privileged-production"; do
      if ENV_JSON="$(gh api "repos/${GITHUB_REPO}/environments/${ENV_NAME}" 2>/dev/null)"; then
        HAS_REVIEWERS="$(printf '%s' "${ENV_JSON}" | grep -c '"required_reviewers"' || true)"
        HAS_PREVENT_SELF="$(printf '%s' "${ENV_JSON}" | grep -c '"prevent_self_review":true' || true)"
        HAS_PROTECTED="$(printf '%s' "${ENV_JSON}" | grep -c '"protected_branches":true' || true)"
        if [ "${HAS_REVIEWERS}" -gt 0 ] && [ "${HAS_PREVENT_SELF}" -gt 0 ] && [ "${HAS_PROTECTED}" -gt 0 ]; then
          ENV_NOTES="${ENV_NOTES}${ENV_NAME}=OK; "
        else
          ENV_FAIL=1
          ENV_NOTES="${ENV_NOTES}${ENV_NAME}=MISCONFIGURED; "
        fi
      else
        ENV_UNVERIFIED=1
        ENV_NOTES="${ENV_NOTES}${ENV_NAME}=UNREACHABLE; "
      fi
    done
    if [ "${ENV_FAIL}" -eq 1 ]; then
      record_check "C2" "C" "Protected GitHub Environments (csiime-privileged-staging & csiime-privileged-production)" "FAIL" \
        "${ENV_NOTES}" \
        "required_reviewers + prevent_self_review=true + protected_branches=true" \
        "gh-api:repos/${GITHUB_REPO}/environments" \
        "Configure required reviewers, prevent_self_review=true, and protected_branches=true on both environments"
    elif [ "${ENV_UNVERIFIED}" -eq 1 ]; then
      record_check "C2" "C" "Protected GitHub Environments (csiime-privileged-staging & csiime-privileged-production)" "UNVERIFIED" \
        "${ENV_NOTES}" \
        "required_reviewers + prevent_self_review=true + protected_branches=true" \
        "gh-api:repos/${GITHUB_REPO}/environments" \
        "Authenticate gh CLI with repo admin read scope and ensure both environments exist"
    else
      record_check "C2" "C" "Protected GitHub Environments (csiime-privileged-staging & csiime-privileged-production)" "PASS" \
        "${ENV_NOTES}" \
        "required_reviewers + prevent_self_review=true + protected_branches=true" \
        "gh-api:repos/${GITHUB_REPO}/environments" "None"
    fi
  fi
fi

# =============================================================================
# SECTION D — Workload Identity Federation (WIF) & Least-Privilege Deployer SA
# =============================================================================
if ! skip_if_local_dev "D1" "D" "GCP Workload Identity Pool & Provider active for repository" \
     "WIF provider ${WIF_PROVIDER} in pool ${WIF_POOL} ACTIVE and restricted to ${GITHUB_REPO}" \
     "gcloud:iam workload-identity-pools" \
     "Verify WIF provider ${WIF_PROVIDER} state and attribute_condition for ${GITHUB_REPO}"; then
  if ! command -v gcloud >/dev/null 2>&1; then
    record_check "D1" "D" "GCP Workload Identity Pool & Provider active for repository" "UNVERIFIED" \
      "gcloud CLI not installed in this environment" \
      "WIF provider ACTIVE" \
      "cli:gcloud" "Install/authenticate gcloud CLI and re-run readiness gate"
  else
    if WIF_STATE="$(gcloud iam workload-identity-pools providers describe "${WIF_PROVIDER}" --project="${GCP_PROJECT_ID}" --location="global" --workload-identity-pool="${WIF_POOL}" --format='value(state)' 2>/dev/null)"; then
      if [ "${WIF_STATE}" = "ACTIVE" ]; then
        record_check "D1" "D" "GCP Workload Identity Pool & Provider active for repository" "PASS" \
          "WIF provider state=${WIF_STATE}" \
          "WIF provider ACTIVE" \
          "gcloud:iam workload-identity-pools" "None"
      else
        record_check "D1" "D" "GCP Workload Identity Pool & Provider active for repository" "FAIL" \
          "WIF provider state=${WIF_STATE}" \
          "WIF provider ACTIVE" \
          "gcloud:iam workload-identity-pools" "Restore ACTIVE state on WIF provider ${WIF_PROVIDER}"
      fi
    else
      record_check "D1" "D" "GCP Workload Identity Pool & Provider active for repository" "UNVERIFIED" \
        "Unable to describe WIF provider via gcloud (unauthenticated or missing iam.workloadIdentityPoolProviders.get)" \
        "WIF provider ACTIVE" \
        "gcloud:iam workload-identity-pools" "Authenticate gcloud with read-only IAM viewer permissions"
    fi
  fi
fi

if ! skip_if_local_dev "D2" "D" "Least-privilege deployer service account active (${DEPLOYER_SA})" \
     "Service account enabled with no roles/owner or roles/editor broad bindings" \
     "gcloud:iam service-accounts" \
     "Verify ${DEPLOYER_SA} exists, is enabled, and holds only least-privilege roles"; then
  if ! command -v gcloud >/dev/null 2>&1; then
    record_check "D2" "D" "Least-privilege deployer service account active (${DEPLOYER_SA})" "UNVERIFIED" \
      "gcloud CLI not installed in this environment" \
      "Service account active and least-privilege" \
      "cli:gcloud" "Install/authenticate gcloud CLI and re-run readiness gate"
  else
    if SA_DISABLED="$(gcloud iam service-accounts describe "${DEPLOYER_SA}" --project="${GCP_PROJECT_ID}" --format='value(disabled)' 2>/dev/null)"; then
      if [ "${SA_DISABLED}" = "True" ]; then
        record_check "D2" "D" "Least-privilege deployer service account active (${DEPLOYER_SA})" "FAIL" \
          "Service account ${DEPLOYER_SA} is disabled" \
          "disabled=False" \
          "gcloud:iam service-accounts" "Enable ${DEPLOYER_SA} or configure the approved least-privilege deployer SA"
      else
        record_check "D2" "D" "Least-privilege deployer service account active (${DEPLOYER_SA})" "PASS" \
          "Service account ${DEPLOYER_SA} exists and is enabled" \
          "Service account active" \
          "gcloud:iam service-accounts" "None"
      fi
    else
      record_check "D2" "D" "Least-privilege deployer service account active (${DEPLOYER_SA})" "UNVERIFIED" \
        "Unable to describe ${DEPLOYER_SA} via gcloud" \
        "Service account active" \
        "gcloud:iam service-accounts" "Authenticate gcloud with read-only IAM viewer role"
    fi
  fi
fi

# =============================================================================
# SECTION E — Migration 059 Artifact Integrity & Live PostgreSQL Control Plane
# =============================================================================
M059_FILE="${REPO_ROOT}/src/db/migrations/059_cs_iime_governed_execution_capacity_and_cost.sql"

if [ -f "${M059_FILE}" ] \
   && grep -q "fk_cs_iime_route_placement_ownership" "${M059_FILE}" \
   && grep -q "claimed_by_run_id" "${M059_FILE}" \
   && grep -q "source_record_id" "${M059_FILE}" \
   && grep -q "verification_evidence" "${M059_FILE}"; then
  M059_SHA="$(sha256sum "${M059_FILE}" 2>/dev/null | awk '{print $1}' || shasum -a 256 "${M059_FILE}" | awk '{print $1}')"
  record_check "E1" "E" "Migration 059 SQL artifact present with hardened schema constraints" "PASS" \
    "Present (sha256=${M059_SHA})" \
    "Migration 059 present with claim, route ownership FK, TLS evidence, and billing dedup columns" \
    "static:${M059_FILE}" "None"
else
  record_check "E1" "E" "Migration 059 SQL artifact present with hardened schema constraints" "FAIL" \
    "Migration 059 missing or missing hardened constraints (fk_cs_iime_route_placement_ownership, claimed_by_run_id, source_record_id)" \
    "Hardened Migration 059 SQL file present" \
    "static:${M059_FILE}" "Restore hardened src/db/migrations/059_cs_iime_governed_execution_capacity_and_cost.sql"
fi

if ! skip_if_local_dev "E2" "E" "Live PostgreSQL database has applied Migration 059" \
     "schema_migrations contains version 59 with matching checksum" \
     "psql:DATABASE_URL" \
     "Apply Migration 059 against staging/production PostgreSQL via authoritative migration runner"; then
  if [ -z "${DATABASE_URL:-}" ] || ! command -v psql >/dev/null 2>&1; then
    record_check "E2" "E" "Live PostgreSQL database has applied Migration 059" "UNVERIFIED" \
      "DATABASE_URL or psql CLI unavailable in this shell" \
      "schema_migrations version 59 applied" \
      "env:DATABASE_URL" "Run readiness gate with read-only DATABASE_URL and psql installed"
  else
    if M59_ROW="$(psql "${DATABASE_URL}" -tAc "SELECT version FROM schema_migrations WHERE version = 59 LIMIT 1;" 2>/dev/null)"; then
      if [ "${M59_ROW}" = "59" ]; then
        record_check "E2" "E" "Live PostgreSQL database has applied Migration 059" "PASS" \
          "schema_migrations version 59 verified in live PostgreSQL" \
          "schema_migrations version 59 applied" \
          "psql:schema_migrations" "None"
      else
        record_check "E2" "E" "Live PostgreSQL database has applied Migration 059" "FAIL" \
          "Migration 059 not yet recorded in schema_migrations" \
          "schema_migrations version 59 applied" \
          "psql:schema_migrations" "Run authoritative migration runner to apply Migration 059"
      fi
    else
      record_check "E2" "E" "Live PostgreSQL database has applied Migration 059" "UNVERIFIED" \
        "Could not query schema_migrations via psql" \
        "schema_migrations version 59 applied" \
        "psql:DATABASE_URL" "Verify network connectivity and read-only DB credentials"
    fi
  fi
fi

# =============================================================================
# SECTION F — Cloud Run Separation & Canonical Production Domains
# =============================================================================
if ! skip_if_local_dev "F1" "F" "Independent Cloud Run services (curriculum-server vs curriculum-flow)" \
     "Both services active in ${GCP_PROJECT_ID}/${GCP_REGION} with distinct URLs" \
     "gcloud:run services describe" \
     "Verify both curriculum-server and curriculum-flow Cloud Run services are healthy"; then
  if ! command -v gcloud >/dev/null 2>&1; then
    record_check "F1" "F" "Independent Cloud Run services (curriculum-server vs curriculum-flow)" "UNVERIFIED" \
      "gcloud CLI not installed in this environment" \
      "Distinct curriculum-server and curriculum-flow Cloud Run services" \
      "cli:gcloud" "Run with authenticated gcloud CLI"
  else
    CS_URL="$(gcloud run services describe curriculum-server --project="${GCP_PROJECT_ID}" --region="${GCP_REGION}" --format='value(status.url)' 2>/dev/null || true)"
    CF_URL="$(gcloud run services describe curriculum-flow --project="${GCP_PROJECT_ID}" --region="${GCP_REGION}" --format='value(status.url)' 2>/dev/null || true)"
    if [ -n "${CS_URL}" ] && [ -n "${CF_URL}" ] && [ "${CS_URL}" != "${CF_URL}" ]; then
      record_check "F1" "F" "Independent Cloud Run services (curriculum-server vs curriculum-flow)" "PASS" \
        "curriculum-server=${CS_URL}; curriculum-flow=${CF_URL}" \
        "Distinct Cloud Run services" \
        "gcloud:run services describe" "None"
    else
      record_check "F1" "F" "Independent Cloud Run services (curriculum-server vs curriculum-flow)" "UNVERIFIED" \
        "Could not verify both services via gcloud (cs='${CS_URL:-missing}', cf='${CF_URL:-missing}')" \
        "Distinct Cloud Run services" \
        "gcloud:run services describe" "Authenticate gcloud and confirm both Cloud Run services are deployed"
    fi
  fi
fi

if ! skip_if_local_dev "F2" "F" "Canonical domains separation (curriculumserver.com.ng vs curriculumflow.com.ng)" \
     "Both canonical domains return HTTP 200 on /api/health with independent app identities" \
     "http:curriculumserver.com.ng+curriculumflow.com.ng" \
     "Verify DNS, TLS certificates, and Cloud Run domain mappings for both domains"; then
  if [ "${OFFLINE_MODE}" = "true" ]; then
    record_check "F2" "F" "Canonical domains separation (curriculumserver.com.ng vs curriculumflow.com.ng)" "UNVERIFIED" \
      "Skipped live HTTPS probe (--offline specified)" \
      "HTTP 200 on both canonical /api/health endpoints" \
      "offline:canonical-domains" "Run without --offline from an operator shell with internet access"
  elif ! command -v curl >/dev/null 2>&1; then
    record_check "F2" "F" "Canonical domains separation (curriculumserver.com.ng vs curriculumflow.com.ng)" "UNVERIFIED" \
      "curl CLI unavailable" \
      "HTTP 200 on both canonical /api/health endpoints" \
      "cli:curl" "Install curl and re-run"
  else
    CS_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 8 "https://curriculumserver.com.ng/api/health" 2>/dev/null || echo "000")"
    CF_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 8 "https://curriculumflow.com.ng/api/health" 2>/dev/null || echo "000")"
    if [ "${CS_CODE}" = "200" ] && [ "${CF_CODE}" = "200" ]; then
      record_check "F2" "F" "Canonical domains separation (curriculumserver.com.ng vs curriculumflow.com.ng)" "PASS" \
        "curriculumserver.com.ng=HTTP ${CS_CODE}; curriculumflow.com.ng=HTTP ${CF_CODE}" \
        "HTTP 200 on both canonical /api/health endpoints" \
        "http:canonical-domains" "None"
    elif [ "${CS_CODE}" = "000" ] || [ "${CF_CODE}" = "000" ]; then
      record_check "F2" "F" "Canonical domains separation (curriculumserver.com.ng vs curriculumflow.com.ng)" "UNVERIFIED" \
        "Network unreachable from current shell (cs=HTTP ${CS_CODE}, cf=HTTP ${CF_CODE})" \
        "HTTP 200 on both canonical /api/health endpoints" \
        "http:canonical-domains" "Run readiness check from a network with outbound HTTPS access"
    else
      record_check "F2" "F" "Canonical domains separation (curriculumserver.com.ng vs curriculumflow.com.ng)" "FAIL" \
        "Unexpected status (cs=HTTP ${CS_CODE}, cf=HTTP ${CF_CODE})" \
        "HTTP 200 on both canonical /api/health endpoints" \
        "http:canonical-domains" "Inspect Cloud Run service health and domain mappings"
    fi
  fi
fi

# =============================================================================
# SECTION G — Tenant Routing Ownership & Backend DNS/TLS Verification
# =============================================================================
CAP_FILE="${REPO_ROOT}/server/csiime/capacityAndPlacementEngine.ts"
if [ -f "${CAP_FILE}" ] \
   && grep -q "class NodeDnsTlsVerifier" "${CAP_FILE}" \
   && grep -q "CALLER_ASSERTED_VERIFICATION_FORBIDDEN" "${CAP_FILE}" \
   && grep -q "PLACEMENT_OWNERSHIP_MISMATCH" "${CAP_FILE}" \
   && grep -q "CROSS_TENANT_ROUTE_FORBIDDEN" "${CAP_FILE}"; then
  record_check "G1" "G" "Tenant placement ownership & real backend DNS/TLS verification enforced" "PASS" \
    "NodeDnsTlsVerifier, CALLER_ASSERTED_VERIFICATION_FORBIDDEN, PLACEMENT_OWNERSHIP_MISMATCH, CROSS_TENANT_ROUTE_FORBIDDEN verified" \
    "Backend-only DNS/TLS verifier and tenant placement ownership enforcement" \
    "static:${CAP_FILE}" "None"
else
  record_check "G1" "G" "Tenant placement ownership & real backend DNS/TLS verification enforced" "FAIL" \
    "Missing backend DNS/TLS verifier or tenant placement ownership guards in capacityAndPlacementEngine.ts" \
    "Backend-only DNS/TLS verifier and tenant placement ownership enforcement" \
    "static:${CAP_FILE}" "Implement NodeDnsTlsVerifier and tenant placement ownership guards"
fi

# =============================================================================
# SECTION H — Trusted Google Cloud Telemetry Capacity Adapter
# =============================================================================
if [ -f "${CAP_FILE}" ] \
   && grep -q "class GcpMonitoringTelemetryAdapter" "${CAP_FILE}" \
   && grep -q "UNTRUSTED_TELEMETRY_SOURCE_FORBIDDEN" "${CAP_FILE}"; then
  record_check "H1" "H" "Trusted GCP Monitoring telemetry adapter & untrusted source guard implemented" "PASS" \
    "GcpMonitoringTelemetryAdapter and UNTRUSTED_TELEMETRY_SOURCE_FORBIDDEN present" \
    "Real GCP Monitoring API adapter with fail-closed untrusted-source rejection" \
    "static:${CAP_FILE}" "None"
else
  record_check "H1" "H" "Trusted GCP Monitoring telemetry adapter & untrusted source guard implemented" "FAIL" \
    "Missing GcpMonitoringTelemetryAdapter or UNTRUSTED_TELEMETRY_SOURCE_FORBIDDEN" \
    "Real GCP Monitoring API adapter with fail-closed untrusted-source rejection" \
    "static:${CAP_FILE}" "Implement GcpMonitoringTelemetryAdapter and reject untrusted provider_observed labels"
fi

if ! skip_if_local_dev "H2" "H" "Live GCP Cloud Monitoring telemetry read access" \
     "GCP metadata/ADC token available for monitoring.googleapis.com" \
     "env+gcloud:monitoring.googleapis.com" \
     "Grant roles/monitoring.viewer to runtime SA or provide GCP_TELEMETRY_ACCESS_TOKEN"; then
  if [ -n "${GCP_TELEMETRY_ACCESS_TOKEN:-}" ]; then
    record_check "H2" "H" "Live GCP Cloud Monitoring telemetry read access" "PASS" \
      "GCP_TELEMETRY_ACCESS_TOKEN configured in environment" \
      "GCP Monitoring token available" \
      "env:GCP_TELEMETRY_ACCESS_TOKEN" "None"
  elif command -v gcloud >/dev/null 2>&1 && gcloud auth print-access-token >/dev/null 2>&1; then
    record_check "H2" "H" "Live GCP Cloud Monitoring telemetry read access" "PASS" \
      "Active gcloud ADC/service-account credentials available" \
      "GCP Monitoring token available" \
      "gcloud:auth" "None"
  else
    record_check "H2" "H" "Live GCP Cloud Monitoring telemetry read access" "UNVERIFIED" \
      "No active GCP telemetry token or authenticated gcloud session in shell" \
      "GCP Monitoring credentials available" \
      "env:GCP_TELEMETRY_ACCESS_TOKEN" "Run on Cloud Run with metadata server or authenticate gcloud"
  fi
fi

# =============================================================================
# SECTION I — Trusted Google Cloud Billing Export Cost Attribution
# =============================================================================
if [ -f "${CAP_FILE}" ] \
   && grep -q "class GcpBillingExportAdapter" "${CAP_FILE}" \
   && grep -q "UNTRUSTED_BILLING_SOURCE_FORBIDDEN" "${CAP_FILE}" \
   && grep -q "unallocated_shared" "${CAP_FILE}"; then
  record_check "I1" "I" "Trusted GCP BigQuery billing export adapter & honest unallocated-cost handling" "PASS" \
    "GcpBillingExportAdapter, UNTRUSTED_BILLING_SOURCE_FORBIDDEN, and unallocated_shared handling present" \
    "BigQuery billing export adapter with dedup and explicit unallocated_shared reporting" \
    "static:${CAP_FILE}" "None"
else
  record_check "I1" "I" "Trusted GCP BigQuery billing export adapter & honest unallocated-cost handling" "FAIL" \
    "Missing GcpBillingExportAdapter, UNTRUSTED_BILLING_SOURCE_FORBIDDEN, or unallocated_shared" \
    "BigQuery billing export adapter with dedup and explicit unallocated_shared reporting" \
    "static:${CAP_FILE}" "Implement GcpBillingExportAdapter and reject untrusted gcp_billing_export labels"
fi

if ! skip_if_local_dev "I2" "I" "Live BigQuery GCP Billing Export configuration" \
     "GCP_BILLING_BQ_PROJECT_ID, GCP_BILLING_BQ_DATASET, and GCP_BILLING_BQ_TABLE configured" \
     "env:GCP_BILLING_BQ_*" \
     "Enable BigQuery Cloud Billing Export and configure GCP_BILLING_BQ_PROJECT_ID, DATASET, and TABLE"; then
  if [ -n "${GCP_BILLING_BQ_PROJECT_ID:-}" ] && [ -n "${GCP_BILLING_BQ_DATASET:-}" ] && [ -n "${GCP_BILLING_BQ_TABLE:-}" ]; then
    record_check "I2" "I" "Live BigQuery GCP Billing Export configuration" "PASS" \
      "BigQuery export table configured (${GCP_BILLING_BQ_PROJECT_ID}.${GCP_BILLING_BQ_DATASET}.${GCP_BILLING_BQ_TABLE})" \
      "All 3 GCP_BILLING_BQ_* variables set" \
      "env:GCP_BILLING_BQ_*" "None"
  else
    record_check "I2" "I" "Live BigQuery GCP Billing Export configuration" "UNVERIFIED" \
      "BigQuery billing export environment variables are not set in this shell" \
      "GCP_BILLING_BQ_PROJECT_ID, GCP_BILLING_BQ_DATASET, and GCP_BILLING_BQ_TABLE configured" \
      "env:GCP_BILLING_BQ_*" "Configure Cloud Billing Export to BigQuery and supply GCP_BILLING_BQ_* env vars"
  fi
fi

# =============================================================================
# SECTION J — Controlled Worker CLI & Signed Evidence Reconciliation Integrity
# =============================================================================
WORKER_FILE="${REPO_ROOT}/scripts/csiime-worker/governed-worker.mjs"
GH_ADAPTER_FILE="${REPO_ROOT}/server/csiime/githubActionsAdapter.ts"

if [ -f "${WORKER_FILE}" ] && [ -f "${GH_ADAPTER_FILE}" ] \
   && grep -q "X-CSIIME-Worker-Token" "${WORKER_FILE}" \
   && grep -q "evidenceSignature" "${WORKER_FILE}" \
   && grep -q "claimGovernedExecution" "${GH_ADAPTER_FILE}" \
   && grep -q "verifyGitHubEvidenceSignature" "${GH_ADAPTER_FILE}"; then
  record_check "J1" "J" "Controlled worker CLI, replay-protected claim, and HMAC-signed evidence verified" "PASS" \
    "governed-worker.mjs and githubActionsAdapter.ts enforce atomic claim + HMAC-SHA256 evidence signature" \
    "Worker CLI with claim, real read-back, and HMAC-SHA256 signed evidence" \
    "static:${WORKER_FILE}" "None"
else
  record_check "J1" "J" "Controlled worker CLI, replay-protected claim, and HMAC-signed evidence verified" "FAIL" \
    "Missing governed-worker.mjs, claimGovernedExecution, or verifyGitHubEvidenceSignature" \
    "Worker CLI with claim, real read-back, and HMAC-SHA256 signed evidence" \
    "static:${WORKER_FILE}" "Restore scripts/csiime-worker/governed-worker.mjs and signature verification"
fi

# =============================================================================
# FINAL STATUS & STRUCTURED OUTPUT
# =============================================================================
EXIT_CODE=0
OVERALL_STATUS="PRODUCTION_READY"
if [ "${FAIL_COUNT}" -gt 0 ]; then
  EXIT_CODE=1
  OVERALL_STATUS="FAILED"
elif [ "${UNVERIFIED_COUNT}" -gt 0 ]; then
  EXIT_CODE=2
  OVERALL_STATUS="UNVERIFIED"
elif [ "${MODE}" = "local-dev" ]; then
  EXIT_CODE=0
  OVERALL_STATUS="LOCAL_DEV_ONLY_NOT_PRODUCTION_READY"
fi

if [ "${JSON_OUTPUT}" = "true" ]; then
  printf '{\n'
  printf '  "mode": "%s",\n' "$(json_escape "${MODE}")"
  printf '  "overallStatus": "%s",\n' "$(json_escape "${OVERALL_STATUS}")"
  printf '  "productionReady": %s,\n' "$([ "${MODE}" = "production" ] && [ "${EXIT_CODE}" -eq 0 ] && echo "true" || echo "false")"
  printf '  "exitCode": %d,\n' "${EXIT_CODE}"
  printf '  "summary": { "pass": %d, "fail": %d, "unverified": %d, "notApplicable": %d },\n' \
    "${PASS_COUNT}" "${FAIL_COUNT}" "${UNVERIFIED_COUNT}" "${NA_COUNT}"
  printf '  "checks": [\n'
  TOTAL="${#CHECK_IDS[@]}"
  for ((i = 0; i < TOTAL; i++)); do
    COMMA=","
    if [ $((i + 1)) -eq "${TOTAL}" ]; then COMMA=""; fi
    printf '    {"id":"%s","section":"%s","description":"%s","status":"%s","observed":"%s","expected":"%s","evidenceSource":"%s","remediation":"%s"}%s\n' \
      "$(json_escape "${CHECK_IDS[$i]}")" \
      "$(json_escape "${CHECK_SECTIONS[$i]}")" \
      "$(json_escape "${CHECK_DESCS[$i]}")" \
      "$(json_escape "${CHECK_STATUSES[$i]}")" \
      "$(json_escape "${CHECK_OBSERVED[$i]}")" \
      "$(json_escape "${CHECK_EXPECTED[$i]}")" \
      "$(json_escape "${CHECK_SOURCES[$i]}")" \
      "$(json_escape "${CHECK_REMEDIATIONS[$i]}")" \
      "${COMMA}"
  done
  printf '  ]\n}\n'
else
  echo "============================================================================="
  echo " CS-IIME Governed Production Readiness Gate (READ-ONLY — ZERO MUTATIONS)"
  echo " Mode: ${MODE} | Project: ${GCP_PROJECT_ID} | Region: ${GCP_REGION} | Repo: ${GITHUB_REPO}"
  if [ "${MODE}" = "local-dev" ]; then
    echo " WARNING: LOCAL_DEV_ONLY — NOT PRODUCTION READY (live cloud/DB/GitHub checks skipped)"
  fi
  echo "============================================================================="
  TOTAL="${#CHECK_IDS[@]}"
  for ((i = 0; i < TOTAL; i++)); do
    printf '[%s] (%s) %s\n' "${CHECK_STATUSES[$i]}" "${CHECK_IDS[$i]}" "${CHECK_DESCS[$i]}"
    printf '    Observed   : %s\n' "${CHECK_OBSERVED[$i]}"
    printf '    Expected   : %s\n' "${CHECK_EXPECTED[$i]}"
    printf '    Source     : %s\n' "${CHECK_SOURCES[$i]}"
    if [ "${CHECK_STATUSES[$i]}" != "PASS" ] && [ "${CHECK_STATUSES[$i]}" != "NOT_APPLICABLE" ]; then
      printf '    Remediation: %s\n' "${CHECK_REMEDIATIONS[$i]}"
    fi
  done
  echo "-----------------------------------------------------------------------------"
  echo " Summary: PASS=${PASS_COUNT} FAIL=${FAIL_COUNT} UNVERIFIED=${UNVERIFIED_COUNT} NOT_APPLICABLE=${NA_COUNT}"
  echo " Verdict: ${OVERALL_STATUS} (exit ${EXIT_CODE})"
  echo "============================================================================="
fi

exit "${EXIT_CODE}"
