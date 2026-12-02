#!/usr/bin/env bash
#
# Read-Only Google Cloud Domain, Cloud Run & Trigger Separation Verification Script
#
# Project:    curious-subject-477114-e4
# Region:     europe-west1
# Repository: beresdowds-afk/CurriculumServer-
#
# Strictly READ-ONLY: does not deploy, modify domain mappings, alter IAM policies,
# or delete any infrastructure.

set -Eeuo pipefail

PROJECT_ID="${PROJECT_ID:-curious-subject-477114-e4}"
REGION="${REGION:-europe-west1}"
SERVER_SERVICE="${SERVER_SERVICE:-curriculum-server}"
FLOW_SERVICE="${FLOW_SERVICE:-curriculum-flow}"

FAILURES=0

pass() { echo "  [PASS] $*"; }
warn() { echo "  [WARN] $*"; }
fail() { echo "  [FAIL] $*"; FAILURES=$((FAILURES + 1)); }

echo "=== Curriculum Server & Curriculum Flow — Read-Only GCP Verification ==="
echo "Project : ${PROJECT_ID}"
echo "Region  : ${REGION}"
echo

if command -v gcloud >/dev/null 2>&1; then
  echo "--- 1. Cloud Run Services ---"
  for SVC in "${SERVER_SERVICE}" "${FLOW_SERVICE}"; do
    if gcloud run services describe "${SVC}" --project="${PROJECT_ID}" --region="${REGION}" >/dev/null 2>&1; then
      URL="$(gcloud run services describe "${SVC}" --project="${PROJECT_ID}" --region="${REGION}" --format='value(status.url)')"
      REV="$(gcloud run services describe "${SVC}" --project="${PROJECT_ID}" --region="${REGION}" --format='value(status.latestReadyRevisionName)')"
      IMG="$(gcloud run services describe "${SVC}" --project="${PROJECT_ID}" --region="${REGION}" --format='value(spec.template.spec.containers[0].image)')"
      SA="$(gcloud run services describe "${SVC}" --project="${PROJECT_ID}" --region="${REGION}" --format='value(spec.template.spec.serviceAccountName)')"
      pass "Service=${SVC} Revision=${REV} SA=${SA} URL=${URL}"
      echo "         Image=${IMG}"
      if [[ "${IMG}" == *":latest" ]]; then
        fail "Service ${SVC} is deployed with mutable :latest tag (${IMG})"
      fi
    else
      fail "Cloud Run service not found or inaccessible: ${SVC}"
    fi
  done

  echo
  echo "--- 2. Custom Domain Mappings (Checking Canonical 4 Domains & Duplicates) ---"
  MAPPINGS="$(gcloud beta run domain-mappings list --project="${PROJECT_ID}" --region="${REGION}" --format='csv[no-heading](metadata.name,spec.routeName,status.conditions[0].status,status.conditions[0].message)' 2>/dev/null || true)"
  echo "${MAPPINGS}"

  verify_mapping() {
    local domain="$1"
    local expected_service="$2"
    local count
    count="$(echo "${MAPPINGS}" | awk -F',' -v d="${domain}" '$1 == d { c++ } END { print c+0 }')"
    if [[ "${count}" -eq 0 ]]; then
      fail "Missing Cloud Run domain mapping for ${domain} (expected -> ${expected_service})"
      return
    elif [[ "${count}" -gt 1 ]]; then
      fail "Duplicate Cloud Run domain mappings detected for ${domain} (count=${count})"
      return
    fi
    local mapped_service
    mapped_service="$(echo "${MAPPINGS}" | awk -F',' -v d="${domain}" '$1 == d { print $2 }')"
    if [[ "${mapped_service}" == "${expected_service}" ]]; then
      pass "Domain ${domain} -> ${mapped_service}"
    else
      fail "Domain ${domain} mapped to '${mapped_service}', expected '${expected_service}'"
    fi
  }

  verify_mapping "curriculumserver.com.ng" "${SERVER_SERVICE}"
  verify_mapping "www.curriculumserver.com.ng" "${SERVER_SERVICE}"
  verify_mapping "curriculumflow.com.ng" "${FLOW_SERVICE}"
  verify_mapping "www.curriculumflow.com.ng" "${FLOW_SERVICE}"

  echo
  echo "--- 3. Cloud Build Triggers (Anti-Race Check vs GitHub Actions) ---"
  TRIGGERS="$(gcloud builds triggers list --project="${PROJECT_ID}" --region=global --format='table(name,disabled,filename,serviceAccount,github.push.branch)' 2>/dev/null || true)"
  echo "${TRIGGERS:-No global triggers found.}"
  REGIONAL_TRIGGERS="$(gcloud builds triggers list --project="${PROJECT_ID}" --region="${REGION}" --format='table(name,disabled,filename,serviceAccount,github.push.branch)' 2>/dev/null || true)"
  echo "${REGIONAL_TRIGGERS:-No regional triggers found in ${REGION}.}"
else
  warn "gcloud CLI is not installed in this environment; skipping GCP control-plane API inspection."
fi

echo
echo "--- 4. Live Canonical HTTPS Identity Verification ---"
verify_live_domain() {
  local domain="$1"
  local expected_identity="$2"
  local expected_title="$3"
  local expected_bundle="$4"
  local forbidden_title="$5"

  local hdr="/tmp/verify-${domain}-headers.txt"
  local html="/tmp/verify-${domain}.html"
  local health="/tmp/verify-${domain}-health.json"

  local code
  code="$(curl -sS --max-time 10 -D "${hdr}" -o "${html}" -w '%{http_code}' "https://${domain}/" || echo '000')"
  if [[ "${code}" != "200" ]]; then
    fail "https://${domain}/ returned HTTP ${code} (expected 200)"
    return
  fi

  if grep -qi "^x-curriculum-app:[[:space:]]*${expected_identity}" "${hdr}" \
    && grep -qi "<title>${expected_title}" "${html}" \
    && grep -q "data-app-identity=\"${expected_identity}\"" "${html}" \
    && grep -Eq "src=\"/assets/${expected_bundle}-[^\"]+\.js\"" "${html}" \
    && ! grep -qi "<title>${forbidden_title}" "${html}"; then
    pass "https://${domain}/ serves ${expected_identity} with expected title, header, and JS bundle"
  else
    fail "https://${domain}/ failed application identity or non-contamination checks"
  fi

  local hcode
  hcode="$(curl -sS --max-time 10 -o "${health}" -w '%{http_code}' "https://${domain}/healthz" || echo '000')"
  if [[ "${hcode}" == "200" ]] && grep -q "\"appIdentity\":\"${expected_identity}\"" "${health}"; then
    pass "https://${domain}/healthz returned healthy identity=${expected_identity}"
  else
    fail "https://${domain}/healthz returned HTTP ${hcode} or unexpected identity"
  fi
}

verify_live_domain "curriculumserver.com.ng" "curriculum_server" "Curriculum Server" "curriculum-server" "Curriculum Flow"
verify_live_domain "www.curriculumserver.com.ng" "curriculum_server" "Curriculum Server" "curriculum-server" "Curriculum Flow"
verify_live_domain "curriculumflow.com.ng" "curriculum_flow" "Curriculum Flow" "curriculum-flow" "Curriculum Server"
verify_live_domain "www.curriculumflow.com.ng" "curriculum_flow" "Curriculum Flow" "curriculum-flow" "Curriculum Server"

echo
if [[ "${FAILURES}" -gt 0 ]]; then
  echo "RESULT: FAILED (${FAILURES} check(s) failed)"
  exit 1
fi
echo "RESULT: PASSED (all verification checks succeeded)"
