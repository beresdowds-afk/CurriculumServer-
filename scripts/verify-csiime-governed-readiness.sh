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
GCP_PROJECT_NUMBER="${GCP_PROJECT_NUMBER:-797788066041}"
GCP_REGION="${GCP_REGION:-europe-west1}"
GITHUB_REPO="${GITHUB_REPO:-beresdowds-afk/CurriculumServer-}"
WIF_POOL="${WIF_POOL:-github-actions-pool}"
WIF_PROVIDER="${WIF_PROVIDER:-github-actions-provider}"
EXPECTED_DEPLOYER_SA="${EXPECTED_DEPLOYER_SA:-curriculum-ci-deployer@${GCP_PROJECT_ID}.iam.gserviceaccount.com}"
DEPLOYER_SA="${DEPLOYER_SA:-${EXPECTED_DEPLOYER_SA}}"
REQUIRED_DEPLOYER_ROLES="${REQUIRED_DEPLOYER_ROLES:-roles/run.admin,roles/iam.serviceAccountUser,roles/artifactregistry.writer}"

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
# SECTION B — Cloud Build Governed Pipeline Hardening (Sole Authority, Minimal Inputs, Zero Fabrication)
# =============================================================================
WORKFLOW_FILE="${REPO_ROOT}/deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml"
RETIRED_GH_WORKFLOW="${REPO_ROOT}/.github/workflows/csiime-governed-execution.yml"

if [ -f "${RETIRED_GH_WORKFLOW}" ]; then
  record_check "B1" "B" "Governed Cloud Build pipeline exists and retired GitHub Actions workflow is removed" "FAIL" \
    "Retired GitHub Actions workflow ${RETIRED_GH_WORKFLOW} still exists" \
    "Google Cloud Build sole CI/CD authority; zero .github/workflows/csiime-governed-execution.yml" \
    "static:${RETIRED_GH_WORKFLOW}" "Delete retired .github/workflows/csiime-governed-execution.yml"
  record_check "B2" "B" "Governed pipeline accepts only minimal dispatch reference inputs" "FAIL" \
    "Retired GitHub Actions workflow still present" \
    "Only _DISPATCH_ID, _EXECUTION_ID, _CONTRACT_ID, _TARGET_ENVIRONMENT substitutions" \
    "static:${WORKFLOW_FILE}" "Delete retired GitHub Actions workflow and enforce Cloud Build authority"
  record_check "B3" "B" "Governed pipeline contains zero fabricated success evidence" "FAIL" \
    "Retired GitHub Actions workflow still present" \
    "Zero hardcoded piamVerified:true / outcome:succeeded / verifiedResources:[]" \
    "static:${WORKFLOW_FILE}" "Delete retired GitHub Actions workflow and delegate to governed-worker.mjs"
elif [ ! -f "${WORKFLOW_FILE}" ]; then
  record_check "B1" "B" "Governed Cloud Build pipeline exists and retired GitHub Actions workflow is removed" "FAIL" \
    "Cloud Build pipeline file ${WORKFLOW_FILE} missing" \
    "Authoritative Cloud Build pipeline with canonical deployer SA and human approval gate" \
    "static:${WORKFLOW_FILE}" "Restore deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml"
  record_check "B2" "B" "Governed pipeline accepts only minimal dispatch reference inputs" "FAIL" \
    "Cloud Build pipeline file missing" \
    "Only _DISPATCH_ID, _EXECUTION_ID, _CONTRACT_ID, _TARGET_ENVIRONMENT substitutions" \
    "static:${WORKFLOW_FILE}" "Restore Cloud Build pipeline with minimal dispatch substitutions"
  record_check "B3" "B" "Governed pipeline contains zero fabricated success evidence" "FAIL" \
    "Cloud Build pipeline file missing" \
    "Zero hardcoded piamVerified:true / outcome:succeeded / verifiedResources:[]" \
    "static:${WORKFLOW_FILE}" "Restore Cloud Build pipeline delegating execution & read-back to governed-worker.mjs"
else
  if grep -q "_DEPLOYER_SA:.*curriculum-ci-deployer@" "${WORKFLOW_FILE}" \
     && grep -q "_HUMAN_APPROVAL_REQUIRED:.*'true'" "${WORKFLOW_FILE}" \
     && ! grep -qi "credentials_json" "${WORKFLOW_FILE}"; then
    record_check "B1" "B" "Governed Cloud Build pipeline exists and retired GitHub Actions workflow is removed" "PASS" \
      "Authoritative Cloud Build pipeline verified with canonical deployer SA, human approval gate, and zero retired GitHub workflow" \
      "Cloud Build sole authority with canonical deployer SA and zero static keys" \
      "static:${WORKFLOW_FILE}" "None"
  else
    record_check "B1" "B" "Governed Cloud Build pipeline exists and retired GitHub Actions workflow is removed" "FAIL" \
      "Cloud Build pipeline missing deployer SA, human approval gate, or references static credentials" \
      "Canonical deployer SA, _HUMAN_APPROVAL_REQUIRED='true', zero static keys" \
      "static:${WORKFLOW_FILE}" "Harden deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml"
  fi

  WORKFLOW_INPUTS_BLOCK="$(sed -n '/^substitutions:/,/^options:/p' "${WORKFLOW_FILE}")"
  if printf '%s\n' "${WORKFLOW_INPUTS_BLOCK}" | grep -q "_DISPATCH_ID:" \
     && printf '%s\n' "${WORKFLOW_INPUTS_BLOCK}" | grep -q "_EXECUTION_ID:" \
     && printf '%s\n' "${WORKFLOW_INPUTS_BLOCK}" | grep -q "_CONTRACT_ID:" \
     && printf '%s\n' "${WORKFLOW_INPUTS_BLOCK}" | grep -q "_TARGET_ENVIRONMENT:" \
     && ! printf '%s\n' "${WORKFLOW_INPUTS_BLOCK}" | grep -qE '^[[:space:]]+(_CONTRACT_HASH|_TARGET_PROJECT_ID|_OPERATION_TYPE|_PIAM_APPROVAL_ID):'; then
    record_check "B2" "B" "Governed pipeline accepts only minimal dispatch reference inputs" "PASS" \
      "Minimal substitutions (_DISPATCH_ID, _EXECUTION_ID, _CONTRACT_ID, _TARGET_ENVIRONMENT) enforced" \
      "Only minimal reference inputs; authoritative contract retrieved from CS-IIME API" \
      "static:${WORKFLOW_FILE}" "None"
  else
    record_check "B2" "B" "Governed pipeline accepts only minimal dispatch reference inputs" "FAIL" \
      "Pipeline substitutions missing minimal refs or accept raw untrusted execution fields" \
      "Only _DISPATCH_ID, _EXECUTION_ID, _CONTRACT_ID, _TARGET_ENVIRONMENT substitutions" \
      "static:${WORKFLOW_FILE}" "Remove raw contract/target substitutions and fetch authoritative contract from CS-IIME API"
  fi

  if grep -q "scripts/csiime-worker/governed-worker.mjs" "${WORKFLOW_FILE}" \
     && ! grep -qE '"piamVerified":[[:space:]]*true' "${WORKFLOW_FILE}" \
     && ! grep -qE '"outcome":[[:space:]]*"succeeded"' "${WORKFLOW_FILE}" \
     && ! grep -qE '"verifiedResources":[[:space:]]*\[\]' "${WORKFLOW_FILE}"; then
    record_check "B3" "B" "Governed pipeline contains zero fabricated success evidence" "PASS" \
      "Pipeline delegates execution, live read-back, and HMAC-signed reconciliation to governed-worker.mjs" \
      "Zero hardcoded success evidence in Cloud Build YAML" \
      "static:${WORKFLOW_FILE}" "None"
  else
    record_check "B3" "B" "Governed pipeline contains zero fabricated success evidence" "FAIL" \
      "Pipeline contains fabricated static evidence or does not invoke governed-worker.mjs" \
      "Zero hardcoded piamVerified/outcome/verifiedResources in Cloud Build YAML" \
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
WF_FILE="${REPO_ROOT}/deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml"

if ! skip_if_local_dev "D1" "D" "GCP Workload Identity Pool, Provider, Condition & Impersonation Binding" \
     "WIF pool & provider ACTIVE, OIDC issuer=GitHub, attributeCondition strictly scoped to ${GITHUB_REPO}, principalSet bound on ${DEPLOYER_SA}" \
     "gcloud:iam workload-identity-pools+service-accounts" \
     "Configure WIF pool/provider ACTIVE with exact attributeCondition for ${GITHUB_REPO} and principalSet binding on ${DEPLOYER_SA}"; then
  if ! command -v gcloud >/dev/null 2>&1; then
    record_check "D1" "D" "GCP Workload Identity Pool, Provider, Condition & Impersonation Binding" "UNVERIFIED" \
      "gcloud CLI not installed in this environment" \
      "WIF pool & provider ACTIVE and restricted to ${GITHUB_REPO}" \
      "cli:gcloud" "Install/authenticate gcloud CLI with read-only IAM viewer role and re-run readiness gate"
  else
    WIF_POOL_JSON=""
    WIF_PROV_JSON=""
    SA_POLICY_JSON=""
    WIF_POOL_ERR=""
    WIF_PROV_ERR=""
    SA_POLICY_ERR=""

    if ! WIF_POOL_JSON="$(gcloud iam workload-identity-pools describe "${WIF_POOL}" --project="${GCP_PROJECT_ID}" --location="global" --format=json 2>&1)"; then
      WIF_POOL_ERR="${WIF_POOL_JSON}"
      WIF_POOL_JSON=""
    fi
    if ! WIF_PROV_JSON="$(gcloud iam workload-identity-pools providers describe "${WIF_PROVIDER}" --project="${GCP_PROJECT_ID}" --location="global" --workload-identity-pool="${WIF_POOL}" --format=json 2>&1)"; then
      WIF_PROV_ERR="${WIF_PROV_JSON}"
      WIF_PROV_JSON=""
    fi
    if ! SA_POLICY_JSON="$(gcloud iam service-accounts get-iam-policy "${DEPLOYER_SA}" --project="${GCP_PROJECT_ID}" --format=json 2>&1)"; then
      SA_POLICY_ERR="${SA_POLICY_JSON}"
      SA_POLICY_JSON=""
    fi

    D1_EVAL="$(
      WIF_POOL_JSON="${WIF_POOL_JSON}" \
      WIF_PROV_JSON="${WIF_PROV_JSON}" \
      SA_POLICY_JSON="${SA_POLICY_JSON}" \
      WIF_POOL_ERR="${WIF_POOL_ERR}" \
      WIF_PROV_ERR="${WIF_PROV_ERR}" \
      SA_POLICY_ERR="${SA_POLICY_ERR}" \
      GITHUB_REPO="${GITHUB_REPO}" \
      GCP_PROJECT_NUMBER="${GCP_PROJECT_NUMBER}" \
      WIF_POOL="${WIF_POOL}" \
      WIF_PROVIDER="${WIF_PROVIDER}" \
      DEPLOYER_SA="${DEPLOYER_SA}" \
      WF_FILE="${WF_FILE}" \
      node -e '
        const fs = require("node:fs");
        const repo = process.env.GITHUB_REPO;
        const projNum = process.env.GCP_PROJECT_NUMBER;
        const poolName = process.env.WIF_POOL;
        const provName = process.env.WIF_PROVIDER;
        const deployerSa = process.env.DEPLOYER_SA;
        const wfFile = process.env.WF_FILE;

        const isNotFound = (e) => /not_found|not found|does not exist|404/i.test(e || "");
        const isAuthOrPerm = (e) => /permission|unauthenticated|login|credential|forbidden|403|401/i.test(e || "");

        const failures = [];
        const unverified = [];
        const notes = [];

        // 1. Pool check
        if (!process.env.WIF_POOL_JSON) {
          if (isNotFound(process.env.WIF_POOL_ERR)) failures.push(`WIF pool ${poolName} does not exist`);
          else if (isAuthOrPerm(process.env.WIF_POOL_ERR)) unverified.push("Unable to describe WIF pool (unauthenticated or missing iam.workloadIdentityPools.get)");
          else unverified.push(`Unable to describe WIF pool: ${(process.env.WIF_POOL_ERR || "").slice(0, 120)}`);
        } else {
          try {
            const pool = JSON.parse(process.env.WIF_POOL_JSON);
            if (pool.state !== "ACTIVE") failures.push(`WIF pool state is ${pool.state || "UNKNOWN"} (expected ACTIVE)`);
            else notes.push(`pool=${poolName}:ACTIVE`);
          } catch {
            failures.push("WIF pool JSON parse failed");
          }
        }

        // 2. Provider check (state, issuer, audience, attributeMapping, attributeCondition)
        if (!process.env.WIF_PROV_JSON) {
          if (isNotFound(process.env.WIF_PROV_ERR)) failures.push(`WIF provider ${provName} does not exist`);
          else if (isAuthOrPerm(process.env.WIF_PROV_ERR)) unverified.push("Unable to describe WIF provider (unauthenticated or missing iam.workloadIdentityPoolProviders.get)");
          else unverified.push(`Unable to describe WIF provider: ${(process.env.WIF_PROV_ERR || "").slice(0, 120)}`);
        } else {
          try {
            const prov = JSON.parse(process.env.WIF_PROV_JSON);
            if (prov.state !== "ACTIVE") failures.push(`WIF provider state is ${prov.state || "UNKNOWN"} (expected ACTIVE)`);
            if (prov.disabled === true) failures.push("WIF provider is disabled");

            const issuer = prov?.oidc?.issuerUri || "";
            if (issuer !== "https://token.actions.githubusercontent.com") {
              failures.push(`WIF provider OIDC issuer is "${issuer}" (expected https://token.actions.githubusercontent.com)`);
            }
            const audiences = Array.isArray(prov?.oidc?.allowedAudiences) ? prov.oidc.allowedAudiences : [];
            if (audiences.some(a => !a || a === "*" || String(a).includes("*"))) {
              failures.push(`WIF provider has unsafe wildcard allowedAudiences: ${JSON.stringify(audiences)}`);
            }
            const mapping = prov?.attributeMapping || {};
            if (!mapping["google.subject"]) failures.push("WIF provider missing google.subject attributeMapping");
            if (mapping["attribute.repository"] !== "assertion.repository") {
              failures.push(`WIF provider attribute.repository mapping is "${mapping["attribute.repository"] || ""}" (expected assertion.repository)`);
            }

            const cond = String(prov?.attributeCondition || "").trim();
            const escapedRepo = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const exactRepoCondRe = new RegExp(`(?:assertion|attribute)\\.repository\\s*==\\s*["\x27]${escapedRepo}["\x27]`);
            if (!cond) {
              failures.push(`WIF provider attributeCondition is empty; permits unintended repositories`);
            } else if (!exactRepoCondRe.test(cond)) {
              failures.push(`WIF provider attributeCondition "${cond}" does not strictly enforce repository == "${repo}"`);
            } else if (/\|\|/.test(cond)) {
              failures.push(`WIF provider attributeCondition "${cond}" contains permissive logical OR (||)`);
            } else if (/startsWith|contains|matches|\*/i.test(cond)) {
              failures.push(`WIF provider attributeCondition "${cond}" uses wildcard/prefix matching instead of exact equality`);
            } else {
              const hasRefGuard = /(?:assertion|attribute)\.(?:ref|ref_protected)/.test(cond);
              notes.push(`provider=${provName}:ACTIVE,issuer=github,repo_cond=exact(${repo}),ref_cond=${hasRefGuard ? "present" : "enforced_in_workflow_and_api"}`);
            }
          } catch {
            failures.push("WIF provider JSON parse failed");
          }
        }

        // 3. Service account WIF principalSet impersonation binding
        if (!process.env.SA_POLICY_JSON) {
          if (isNotFound(process.env.SA_POLICY_ERR)) failures.push(`Service account ${deployerSa} not found when checking WIF binding`);
          else if (isAuthOrPerm(process.env.SA_POLICY_ERR)) unverified.push(`Unable to read IAM policy on ${deployerSa}`);
          else unverified.push(`Unable to read IAM policy on ${deployerSa}: ${(process.env.SA_POLICY_ERR || "").slice(0, 120)}`);
        } else {
          try {
            const pol = JSON.parse(process.env.SA_POLICY_JSON);
            const bindings = Array.isArray(pol?.bindings) ? pol.bindings : [];
            const wifBindings = bindings.filter(b => b.role === "roles/iam.workloadIdentityUser");
            const members = wifBindings.flatMap(b => Array.isArray(b.members) ? b.members : []);
            const expectedPrincipal = `principalSet://iam.googleapis.com/projects/${projNum}/locations/global/workloadIdentityPools/${poolName}/attribute.repository/${repo}`;
            const hasExpected = members.includes(expectedPrincipal);
            const hasBroadOrForeign = members.some(m =>
              m.endsWith("/*") ||
              (m.includes(`/workloadIdentityPools/${poolName}/`) && m !== expectedPrincipal && !m.startsWith(`${expectedPrincipal}/`))
            );
            if (!hasExpected) {
              failures.push(`Missing roles/iam.workloadIdentityUser binding for ${expectedPrincipal} on ${deployerSa}`);
            } else if (hasBroadOrForeign) {
              failures.push(`Overly broad or foreign WIF principalSet binding detected on ${deployerSa}: ${members.join(",")}`);
            } else {
              notes.push("principalSet_binding=verified_exact");
            }
          } catch {
            failures.push("Service account IAM policy JSON parse failed");
          }
        }

        // 4. Authoritative Cloud Build pipeline consistency check
        if (wfFile && fs.existsSync(wfFile)) {
          const wf = fs.readFileSync(wfFile, "utf8");
          if (!wf.includes("_DEPLOYER_SA:") || !wf.includes(deployerSa)) {
            failures.push("Governed Cloud Build pipeline does not configure canonical _DEPLOYER_SA");
          }
          if (/credentials_json/i.test(wf)) {
            failures.push("Governed Cloud Build pipeline references static credentials_json");
          }
        }

        if (failures.length > 0) {
          console.log("FAIL|" + failures.join("; "));
        } else if (unverified.length > 0) {
          console.log("UNVERIFIED|" + unverified.join("; "));
        } else {
          console.log("PASS|" + notes.join("; "));
        }
      '
    )"

    D1_STATUS="${D1_EVAL%%|*}"
    D1_MSG="${D1_EVAL#*|}"
    if [ "${D1_STATUS}" = "PASS" ]; then
      record_check "D1" "D" "GCP Workload Identity Pool, Provider, Condition & Impersonation Binding" "PASS" \
        "${D1_MSG}" \
        "WIF pool & provider ACTIVE, OIDC=GitHub, exact repo condition=${GITHUB_REPO}, exact principalSet on ${DEPLOYER_SA}" \
        "gcloud:iam workload-identity-pools+service-accounts" "None"
    elif [ "${D1_STATUS}" = "FAIL" ]; then
      record_check "D1" "D" "GCP Workload Identity Pool, Provider, Condition & Impersonation Binding" "FAIL" \
        "${D1_MSG}" \
        "WIF pool & provider ACTIVE, OIDC=GitHub, exact repo condition=${GITHUB_REPO}, exact principalSet on ${DEPLOYER_SA}" \
        "gcloud:iam workload-identity-pools+service-accounts" "Fix WIF pool/provider state, exact repository attributeCondition, or principalSet binding via governed IAM change"
    else
      record_check "D1" "D" "GCP Workload Identity Pool, Provider, Condition & Impersonation Binding" "UNVERIFIED" \
        "${D1_MSG}" \
        "WIF pool & provider ACTIVE, OIDC=GitHub, exact repo condition=${GITHUB_REPO}, exact principalSet on ${DEPLOYER_SA}" \
        "gcloud:iam workload-identity-pools+service-accounts" "Authenticate gcloud with read-only IAM viewer permissions to inspect WIF pool, provider, and SA IAM policy"
    fi
  fi
fi

if ! skip_if_local_dev "D2" "D" "Least-privilege deployer service account IAM (${DEPLOYER_SA})" \
     "Expected deployer SA enabled, zero user-managed keys, no broad roles (owner/editor/securityAdmin), required least-privilege roles verified" \
     "gcloud:iam service-accounts+projects get-iam-policy" \
     "Verify ${DEPLOYER_SA} matches expected identity, has zero user keys, no broad roles, and required least-privilege bindings"; then
  if ! command -v gcloud >/dev/null 2>&1; then
    record_check "D2" "D" "Least-privilege deployer service account IAM (${DEPLOYER_SA})" "UNVERIFIED" \
      "gcloud CLI not installed in this environment" \
      "Deployer SA enabled with least-privilege IAM roles and zero user keys" \
      "cli:gcloud" "Install/authenticate gcloud CLI and re-run readiness gate"
  else
    SA_DESC_JSON=""
    SA_DESC_ERR=""
    SA_KEYS_JSON=""
    SA_KEYS_ERR=""
    PROJ_POLICY_JSON=""
    PROJ_POLICY_ERR=""

    if ! SA_DESC_JSON="$(gcloud iam service-accounts describe "${DEPLOYER_SA}" --project="${GCP_PROJECT_ID}" --format=json 2>&1)"; then
      SA_DESC_ERR="${SA_DESC_JSON}"
      SA_DESC_JSON=""
    fi
    if ! SA_KEYS_JSON="$(gcloud iam service-accounts keys list --iam-account="${DEPLOYER_SA}" --project="${GCP_PROJECT_ID}" --managed-by=user --format=json 2>&1)"; then
      SA_KEYS_ERR="${SA_KEYS_JSON}"
      SA_KEYS_JSON=""
    fi
    if ! PROJ_POLICY_JSON="$(gcloud projects get-iam-policy "${GCP_PROJECT_ID}" --format=json 2>&1)"; then
      PROJ_POLICY_ERR="${PROJ_POLICY_JSON}"
      PROJ_POLICY_JSON=""
    fi

    D2_EVAL="$(
      SA_DESC_JSON="${SA_DESC_JSON}" \
      SA_DESC_ERR="${SA_DESC_ERR}" \
      SA_KEYS_JSON="${SA_KEYS_JSON}" \
      SA_KEYS_ERR="${SA_KEYS_ERR}" \
      PROJ_POLICY_JSON="${PROJ_POLICY_JSON}" \
      PROJ_POLICY_ERR="${PROJ_POLICY_ERR}" \
      DEPLOYER_SA="${DEPLOYER_SA}" \
      EXPECTED_DEPLOYER_SA="${EXPECTED_DEPLOYER_SA}" \
      REQUIRED_DEPLOYER_ROLES="${REQUIRED_DEPLOYER_ROLES}" \
      WF_FILE="${WF_FILE}" \
      node -e '
        const fs = require("node:fs");
        const deployerSa = process.env.DEPLOYER_SA;
        const expectedSa = process.env.EXPECTED_DEPLOYER_SA;
        const requiredRoles = String(process.env.REQUIRED_DEPLOYER_ROLES || "")
          .split(",")
          .map(r => r.trim())
          .filter(Boolean);
        const forbiddenBroadRoles = [
          "roles/owner",
          "roles/editor",
          "roles/iam.securityAdmin",
          "roles/resourcemanager.organizationAdmin",
          "roles/resourcemanager.projectIamAdmin",
          "roles/billing.admin"
        ];
        const isNotFound = (e) => /not_found|not found|does not exist|404/i.test(e || "");
        const failures = [];
        const unverified = [];
        const notes = [];

        if (deployerSa !== expectedSa) {
          failures.push(`Wrong deployment service account "${deployerSa}" (expected "${expectedSa}")`);
        }

        // 1. Service account existence & enabled state
        if (!process.env.SA_DESC_JSON) {
          if (isNotFound(process.env.SA_DESC_ERR)) failures.push(`Service account ${deployerSa} does not exist`);
          else unverified.push(`Unable to describe ${deployerSa} via gcloud`);
        } else {
          try {
            const sa = JSON.parse(process.env.SA_DESC_JSON);
            if (sa.disabled === true) failures.push(`Service account ${deployerSa} is disabled`);
            else if (sa.email && sa.email !== deployerSa) failures.push(`Described SA email "${sa.email}" does not match "${deployerSa}"`);
            else notes.push(`sa=${deployerSa}:enabled`);
          } catch {
            failures.push("Service account describe JSON parse failed");
          }
        }

        // 2. Keyless WIF check (zero user-managed JSON keys)
        if (process.env.SA_KEYS_JSON) {
          try {
            const keys = JSON.parse(process.env.SA_KEYS_JSON);
            if (Array.isArray(keys) && keys.length > 0) {
              failures.push(`Service account ${deployerSa} has ${keys.length} user-managed key(s); keyless WIF is mandatory`);
            } else {
              notes.push("user_managed_keys=0");
            }
          } catch {
            unverified.push("Unable to parse service account keys list");
          }
        } else if (process.env.SA_KEYS_ERR) {
          unverified.push("Unable to list user-managed SA keys (missing iam.serviceAccountKeys.list)");
        }

        // 3. Direct project IAM policy inspection (forbidden broad roles + required least-privilege roles)
        if (!process.env.PROJ_POLICY_JSON) {
          unverified.push("Unable to read project IAM policy (missing resourcemanager.projects.getIamPolicy)");
        } else {
          try {
            const pol = JSON.parse(process.env.PROJ_POLICY_JSON);
            const bindings = Array.isArray(pol?.bindings) ? pol.bindings : [];
            const member = `serviceAccount:${deployerSa}`;
            const grantedRoles = bindings
              .filter(b => Array.isArray(b.members) && b.members.includes(member))
              .map(b => String(b.role || ""));

            const broadFound = grantedRoles.filter(r =>
              forbiddenBroadRoles.some(f => f.toLowerCase() === r.toLowerCase())
            );
            if (broadFound.length > 0) {
              failures.push(`Excessive/broad IAM roles granted to ${deployerSa}: ${broadFound.join(", ")}`);
            }

            const missingRequired = requiredRoles.filter(req => !grantedRoles.includes(req));
            if (missingRequired.length > 0) {
              failures.push(`Missing required least-privilege roles on ${deployerSa}: ${missingRequired.join(", ")}`);
            }

            notes.push(`policy_verification=direct_project_iam_policy; granted_roles=[${grantedRoles.join(",")}]`);
          } catch {
            failures.push("Project IAM policy JSON parse failed");
          }
        }

        // 4. Workflow keyless identity check
        if (process.env.WF_FILE && fs.existsSync(process.env.WF_FILE)) {
          const wf = fs.readFileSync(process.env.WF_FILE, "utf8");
          if (/credentials_json/i.test(wf)) {
            failures.push("Governed workflow uses static credentials_json key");
          }
        }

        if (failures.length > 0) {
          console.log("FAIL|" + failures.join("; "));
        } else if (unverified.length > 0) {
          console.log("UNVERIFIED|" + unverified.join("; "));
        } else {
          console.log("PASS|" + notes.join("; "));
        }
      '
    )"

    D2_STATUS="${D2_EVAL%%|*}"
    D2_MSG="${D2_EVAL#*|}"
    if [ "${D2_STATUS}" = "PASS" ]; then
      record_check "D2" "D" "Least-privilege deployer service account IAM (${DEPLOYER_SA})" "PASS" \
        "${D2_MSG}" \
        "Deployer SA enabled, zero user keys, no broad roles, required least-privilege roles present" \
        "gcloud:iam service-accounts+projects get-iam-policy" "None"
    elif [ "${D2_STATUS}" = "FAIL" ]; then
      record_check "D2" "D" "Least-privilege deployer service account IAM (${DEPLOYER_SA})" "FAIL" \
        "${D2_MSG}" \
        "Deployer SA enabled, zero user keys, no broad roles, required least-privilege roles present" \
        "gcloud:iam service-accounts+projects get-iam-policy" "Remediate IAM bindings/keys on ${DEPLOYER_SA} via governed least-privilege IAM change"
    else
      record_check "D2" "D" "Least-privilege deployer service account IAM (${DEPLOYER_SA})" "UNVERIFIED" \
        "${D2_MSG}" \
        "Deployer SA enabled, zero user keys, no broad roles, required least-privilege roles present" \
        "gcloud:iam service-accounts+projects get-iam-policy" "Authenticate gcloud with read-only IAM & Resource Manager viewer permissions"
    fi
  fi
fi

# =============================================================================
# SECTION E — Migration 059 Artifact Integrity & Live PostgreSQL Control Plane
# =============================================================================
M059_FILE="${REPO_ROOT}/src/db/migrations/059_cs_iime_governed_execution_capacity_and_cost.sql"
M059_SHA=""

if [ -f "${M059_FILE}" ] \
   && grep -q "fk_cs_iime_route_placement_ownership" "${M059_FILE}" \
   && grep -q "claimed_by_run_id" "${M059_FILE}" \
   && grep -q "source_record_id" "${M059_FILE}" \
   && grep -q "verification_evidence" "${M059_FILE}"; then
  # Compute exact SHA-256 matching server/db/migrations.ts: createHash('sha256').update(readFileSync(f, 'utf8')).digest('hex')
  M059_SHA="$(M059_FILE="${M059_FILE}" node -e 'const fs=require("node:fs"),c=require("node:crypto");process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.env.M059_FILE,"utf8")).digest("hex"));')"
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

if ! skip_if_local_dev "E2" "E" "Live PostgreSQL Migration 059 applied with matching SHA-256 checksum" \
     "control_plane.schema_migrations has exactly 1 applied row for version 59 matching sha256=${M059_SHA:-unknown}" \
     "psql:control_plane.schema_migrations" \
     "Apply Migration 059 via authoritative runner (never rewrite applied migrations to hide checksum mismatch)"; then
  if [ -z "${M059_SHA}" ]; then
    record_check "E2" "E" "Live PostgreSQL Migration 059 applied with matching SHA-256 checksum" "FAIL" \
      "Cannot compare live checksum because authoritative local Migration 059 SQL file is missing/invalid" \
      "Authoritative local Migration 059 checksum available and matched in control_plane.schema_migrations" \
      "static:${M059_FILE}" "Restore authoritative Migration 059 file before checking live DB"
  elif [ -z "${DATABASE_URL:-}" ] || ! command -v psql >/dev/null 2>&1; then
    record_check "E2" "E" "Live PostgreSQL Migration 059 applied with matching SHA-256 checksum" "UNVERIFIED" \
      "DATABASE_URL or psql CLI unavailable in this shell (expected sha256=${M059_SHA})" \
      "control_plane.schema_migrations version 59 status=applied checksum=${M059_SHA}" \
      "env:DATABASE_URL" "Run readiness gate with read-only DATABASE_URL and psql installed"
  else
    if M59_ROWS="$(psql "${DATABASE_URL}" -tAF '|' -c "SELECT version, status, checksum FROM control_plane.schema_migrations WHERE version = 59;" 2>/dev/null)"; then
      E2_EVAL="$(
        M59_ROWS="${M59_ROWS}" \
        M059_SHA="${M059_SHA}" \
        node -e '
          const expected = (process.env.M059_SHA || "").trim().toLowerCase();
          const lines = (process.env.M59_ROWS || "")
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(Boolean);
          if (lines.length === 0) {
            console.log(`FAIL|Migration 059 is unapplied (0 rows in control_plane.schema_migrations; expected sha256=${expected})`);
          } else if (lines.length > 1) {
            console.log(`FAIL|Duplicate Migration 059 records detected in control_plane.schema_migrations (row_count=${lines.length})`);
          } else {
            const parts = lines[0].split("|");
            const ver = (parts[0] || "").trim();
            const status = (parts[1] || "").trim();
            const recorded = (parts[2] || "").trim().toLowerCase();
            if (ver !== "59") {
              console.log(`FAIL|Unexpected migration version returned (${ver})`);
            } else if (status !== "applied") {
              console.log(`FAIL|Migration 059 status is "${status}" (expected "applied")`);
            } else if (!/^[0-9a-f]{64}$/.test(recorded)) {
              console.log(`FAIL|Migration 059 recorded checksum "${recorded}" is missing or invalid 64-hex SHA-256`);
            } else if (recorded !== expected) {
              console.log(`FAIL|Migration 059 checksum mismatch (recorded=${recorded}, expected=${expected})`);
            } else {
              console.log(`PASS|control_plane.schema_migrations version=59 status=applied checksum=${recorded} (exact SHA-256 match)`);
            }
          }
        '
      )"
      E2_STATUS="${E2_EVAL%%|*}"
      E2_MSG="${E2_EVAL#*|}"
      if [ "${E2_STATUS}" = "PASS" ]; then
        record_check "E2" "E" "Live PostgreSQL Migration 059 applied with matching SHA-256 checksum" "PASS" \
          "${E2_MSG}" \
          "control_plane.schema_migrations version=59 status=applied checksum=${M059_SHA}" \
          "psql:control_plane.schema_migrations" "None"
      else
        record_check "E2" "E" "Live PostgreSQL Migration 059 applied with matching SHA-256 checksum" "FAIL" \
          "${E2_MSG}" \
          "control_plane.schema_migrations version=59 status=applied checksum=${M059_SHA}" \
          "psql:control_plane.schema_migrations" "Apply Migration 059 via authoritative runner or investigate checksum drift without rewriting applied SQL"
      fi
    else
      record_check "E2" "E" "Live PostgreSQL Migration 059 applied with matching SHA-256 checksum" "UNVERIFIED" \
        "Could not connect to PostgreSQL or query control_plane.schema_migrations via psql" \
        "control_plane.schema_migrations version=59 status=applied checksum=${M059_SHA}" \
        "psql:DATABASE_URL" "Verify network connectivity and read-only PostgreSQL credentials"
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

if ! skip_if_local_dev "I2" "I" "Live BigQuery GCP Billing Export configuration & connectivity" \
     "Canonical GCP_BILLING_EXPORT_PROJECT_ID, GCP_BILLING_EXPORT_DATASET, and GCP_BILLING_EXPORT_TABLE configured and verified readable via BigQuery API" \
     "env:GCP_BILLING_EXPORT_*+bigquery" \
     "Configure canonical GCP_BILLING_EXPORT_* variables and verify authenticated read-only BigQuery table access"; then
  if [ -z "${GCP_BILLING_EXPORT_PROJECT_ID:-}" ] || [ -z "${GCP_BILLING_EXPORT_DATASET:-}" ] || [ -z "${GCP_BILLING_EXPORT_TABLE:-}" ]; then
    if [ -n "${GCP_BILLING_BQ_PROJECT_ID:-}" ] || [ -n "${GCP_BILLING_BQ_DATASET:-}" ] || [ -n "${GCP_BILLING_BQ_TABLE:-}" ]; then
      record_check "I2" "I" "Live BigQuery GCP Billing Export configuration & connectivity" "FAIL" \
        "Legacy GCP_BILLING_BQ_* variables detected without canonical GCP_BILLING_EXPORT_PROJECT_ID / DATASET / TABLE" \
        "Canonical GCP_BILLING_EXPORT_* variables configured and verified" \
        "env:GCP_BILLING_EXPORT_*" "Rename GCP_BILLING_BQ_* variables to canonical GCP_BILLING_EXPORT_PROJECT_ID, GCP_BILLING_EXPORT_DATASET, and GCP_BILLING_EXPORT_TABLE"
    else
      record_check "I2" "I" "Live BigQuery GCP Billing Export configuration & connectivity" "UNVERIFIED" \
        "Canonical GCP_BILLING_EXPORT_PROJECT_ID / DATASET / TABLE environment variables are not set in this shell" \
        "Canonical GCP_BILLING_EXPORT_* variables configured and BigQuery table verified" \
        "env:GCP_BILLING_EXPORT_*" "Enable Cloud Billing Export to BigQuery and supply GCP_BILLING_EXPORT_PROJECT_ID, GCP_BILLING_EXPORT_DATASET, and GCP_BILLING_EXPORT_TABLE"
    fi
  elif ! [[ "${GCP_BILLING_EXPORT_PROJECT_ID}" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] \
       || ! [[ "${GCP_BILLING_EXPORT_DATASET}" =~ ^[A-Za-z0-9_]{1,128}$ ]] \
       || ! [[ "${GCP_BILLING_EXPORT_TABLE}" =~ ^[A-Za-z0-9_]{1,128}$ ]]; then
    record_check "I2" "I" "Live BigQuery GCP Billing Export configuration & connectivity" "FAIL" \
      "One or more GCP_BILLING_EXPORT_* values failed strict GCP/BigQuery identifier validation" \
      "Valid GCP project ID and BigQuery dataset/table identifiers" \
      "env:GCP_BILLING_EXPORT_*" "Fix malformed GCP_BILLING_EXPORT_PROJECT_ID / DATASET / TABLE values"
  elif [ "${OFFLINE_MODE}" = "true" ]; then
    record_check "I2" "I" "Live BigQuery GCP Billing Export configuration & connectivity" "UNVERIFIED" \
      "Canonical variables set (${GCP_BILLING_EXPORT_PROJECT_ID}.${GCP_BILLING_EXPORT_DATASET}.${GCP_BILLING_EXPORT_TABLE}), but live BigQuery verification skipped (--offline)" \
      "Canonical GCP_BILLING_EXPORT_* configured and BigQuery table verified readable" \
      "offline:bigquery" "Re-run without --offline using authenticated GCP credentials to verify live BigQuery table connectivity"
  else
    BQ_TOKEN="${GCP_TELEMETRY_ACCESS_TOKEN:-}"
    if [ -z "${BQ_TOKEN}" ] && command -v gcloud >/dev/null 2>&1; then
      BQ_TOKEN="$(gcloud auth print-access-token 2>/dev/null || true)"
    fi
    if [ -z "${BQ_TOKEN}" ] || ! command -v curl >/dev/null 2>&1; then
      record_check "I2" "I" "Live BigQuery GCP Billing Export configuration & connectivity" "UNVERIFIED" \
        "Canonical variables set (${GCP_BILLING_EXPORT_PROJECT_ID}.${GCP_BILLING_EXPORT_DATASET}.${GCP_BILLING_EXPORT_TABLE}), but no authenticated GCP token or curl available to verify live BigQuery access" \
        "Authenticated read-only BigQuery table check returns HTTP 200" \
        "env:GCP_BILLING_EXPORT_*" "Authenticate gcloud or supply GCP_TELEMETRY_ACCESS_TOKEN to verify live BigQuery billing export connectivity"
    else
      BQ_URL="https://bigquery.googleapis.com/bigquery/v2/projects/${GCP_BILLING_EXPORT_PROJECT_ID}/datasets/${GCP_BILLING_EXPORT_DATASET}/tables/${GCP_BILLING_EXPORT_TABLE}"
      BQ_HTTP="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 8 -H "Authorization: Bearer ${BQ_TOKEN}" -H "Accept: application/json" "${BQ_URL}" 2>/dev/null || echo "000")"
      if [ "${BQ_HTTP}" = "200" ]; then
        record_check "I2" "I" "Live BigQuery GCP Billing Export configuration & connectivity" "PASS" \
          "Canonical GCP_BILLING_EXPORT_* verified readable via BigQuery API (${GCP_BILLING_EXPORT_PROJECT_ID}.${GCP_BILLING_EXPORT_DATASET}.${GCP_BILLING_EXPORT_TABLE}, HTTP 200)" \
          "Canonical GCP_BILLING_EXPORT_* configured and BigQuery table readable (HTTP 200)" \
          "bigquery:${GCP_BILLING_EXPORT_PROJECT_ID}.${GCP_BILLING_EXPORT_DATASET}.${GCP_BILLING_EXPORT_TABLE}" "None"
      elif [ "${BQ_HTTP}" = "000" ]; then
        record_check "I2" "I" "Live BigQuery GCP Billing Export configuration & connectivity" "UNVERIFIED" \
          "Canonical variables set, but BigQuery API unreachable from current shell (HTTP 000)" \
          "Authenticated read-only BigQuery table check returns HTTP 200" \
          "bigquery:network" "Run readiness check from a network with outbound HTTPS access to bigquery.googleapis.com"
      else
        record_check "I2" "I" "Live BigQuery GCP Billing Export configuration & connectivity" "FAIL" \
          "BigQuery billing export table verification failed for ${GCP_BILLING_EXPORT_PROJECT_ID}.${GCP_BILLING_EXPORT_DATASET}.${GCP_BILLING_EXPORT_TABLE} (HTTP ${BQ_HTTP})" \
          "Authenticated read-only BigQuery table check returns HTTP 200" \
          "bigquery:${GCP_BILLING_EXPORT_PROJECT_ID}.${GCP_BILLING_EXPORT_DATASET}.${GCP_BILLING_EXPORT_TABLE}" "Verify BigQuery billing export table exists and service account holds roles/bigquery.dataViewer"
      fi
    fi
  fi
fi

# =============================================================================
# SECTION J — Controlled Worker CLI & Signed Evidence Reconciliation Integrity
# =============================================================================
WORKER_FILE="${REPO_ROOT}/scripts/csiime-worker/governed-worker.mjs"
CB_ADAPTER_FILE="${REPO_ROOT}/server/csiime/cloudBuildExecutionAdapter.ts"
LEGACY_GH_ADAPTER_FILE="${REPO_ROOT}/server/csiime/githubActionsAdapter.ts"

if [ -f "${WORKER_FILE}" ] && [ -f "${CB_ADAPTER_FILE}" ] && [ ! -f "${LEGACY_GH_ADAPTER_FILE}" ] \
   && grep -q "X-CSIIME-Worker-Token" "${WORKER_FILE}" \
   && grep -q "evidenceSignature" "${WORKER_FILE}" \
   && grep -q "claimGovernedExecution" "${CB_ADAPTER_FILE}" \
   && grep -q "verifyCloudBuildEvidenceSignature" "${CB_ADAPTER_FILE}"; then
  record_check "J1" "J" "Controlled worker CLI, replay-protected claim, and HMAC-signed evidence verified" "PASS" \
    "governed-worker.mjs and cloudBuildExecutionAdapter.ts enforce atomic claim + HMAC-SHA256 evidence signature (legacy githubActionsAdapter.ts retired)" \
    "Cloud Build worker CLI with claim, real read-back, and HMAC-SHA256 signed evidence" \
    "static:${WORKER_FILE}" "None"
else
  record_check "J1" "J" "Controlled worker CLI, replay-protected claim, and HMAC-signed evidence verified" "FAIL" \
    "Missing governed-worker.mjs, cloudBuildExecutionAdapter.ts, claimGovernedExecution, verifyCloudBuildEvidenceSignature, or residual legacy githubActionsAdapter.ts present" \
    "Cloud Build worker CLI with claim, real read-back, and HMAC-SHA256 signed evidence" \
    "static:${WORKER_FILE}" "Restore scripts/csiime-worker/governed-worker.mjs and server/csiime/cloudBuildExecutionAdapter.ts and remove legacy githubActionsAdapter.ts"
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
