#!/usr/bin/env bash
# =============================================================================
# CS-IIME Phase 12 — Read-Only Operator Readiness Verification Script
#
# Verifies live GCP, Cloud Run, WIF, GitHub Environments, and PostgreSQL
# Migration 059 readiness WITHOUT mutating any live infrastructure.
#
# Usage:
#   ./scripts/verify-csiime-governed-readiness.sh
# =============================================================================
set -euo pipefail

GCP_PROJECT_ID="${GCP_PROJECT_ID:-curious-subject-477114-e4}"
GCP_REGION="${GCP_REGION:-europe-west1}"
GITHUB_REPO="${GITHUB_REPO:-beresdowds-afk/CurriculumServer-}"
WIF_POOL="github-actions-pool"
WIF_PROVIDER="github-actions-provider"
DEPLOYER_SA="curriculum-ci-deployer@${GCP_PROJECT_ID}.iam.gserviceaccount.com"

echo "=== CS-IIME Governed Execution Readiness Audit (READ-ONLY) ==="
echo "Project: ${GCP_PROJECT_ID} | Region: ${GCP_REGION} | Repo: ${GITHUB_REPO}"
echo ""

echo "[1/5] Checking Cloud Run services separation (curriculum-server vs curriculum-flow)..."
if command -v gcloud >/dev/null 2>&1; then
  gcloud run services describe curriculum-server --project="${GCP_PROJECT_ID}" --region="${GCP_REGION}" --format='value(status.url,status.latestReadyRevisionName)' || echo "WARN: curriculum-server not reachable"
  gcloud run services describe curriculum-flow --project="${GCP_PROJECT_ID}" --region="${GCP_REGION}" --format='value(status.url,status.latestReadyRevisionName)' || echo "WARN: curriculum-flow not reachable"
else
  echo "SKIP: gcloud CLI not installed in this shell."
fi

echo ""
echo "[2/5] Checking Workload Identity Federation & least-privilege deployer SA..."
if command -v gcloud >/dev/null 2>&1; then
  gcloud iam workload-identity-pools providers describe "${WIF_PROVIDER}" \
    --project="${GCP_PROJECT_ID}" \
    --location="global" \
    --workload-identity-pool="${WIF_POOL}" \
    --format='value(name,state)' || echo "WARN: WIF provider not found"
  gcloud iam service-accounts describe "${DEPLOYER_SA}" \
    --project="${GCP_PROJECT_ID}" \
    --format='value(email,disabled)' || echo "WARN: Deployer SA not found"
else
  echo "SKIP: gcloud CLI not installed in this shell."
fi

echo ""
echo "[3/5] Checking protected GitHub Environments (csiime-privileged-staging / csiime-privileged-production)..."
if command -v gh >/dev/null 2>&1; then
  for ENV_NAME in "csiime-privileged-staging" "csiime-privileged-production"; do
    echo " -> Inspecting GitHub Environment: ${ENV_NAME}"
    gh api "repos/${GITHUB_REPO}/environments/${ENV_NAME}" \
      --jq '{name: .name, rules: [.protection_rules[] | {type, prevent_self_review, reviewer_count: (.reviewers | length?)}], branch_policy: .deployment_branch_policy}' \
      || echo "WARN: Environment '${ENV_NAME}' is not yet configured with required reviewers + prevent_self_review=true + protected_branches=true."
  done
else
  echo "SKIP: gh CLI not installed in this shell."
fi

echo ""
echo "[4/5] Checking canonical production domains separation..."
if command -v curl >/dev/null 2>&1; then
  for URL in "https://curriculumserver.com.ng/api/health" "https://curriculumflow.com.ng/api/health"; do
    echo -n " -> ${URL}: "
    curl -sS -o /dev/null -w "HTTP %{http_code}\n" --max-time 8 "${URL}" || echo "UNREACHABLE"
  done
else
  echo "SKIP: curl not installed in this shell."
fi

echo ""
echo "[5/5] Checking Migration 059 SQL artifact presence..."
if [ -f "src/db/migrations/059_cs_iime_governed_execution_capacity_and_cost.sql" ]; then
  echo "OK: src/db/migrations/059_cs_iime_governed_execution_capacity_and_cost.sql present."
else
  echo "FAIL: Migration 059 SQL file missing!"
  exit 1
fi

echo ""
echo "=== Read-only readiness check complete (zero mutations performed). ==="
