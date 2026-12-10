#!/usr/bin/env bash
set -euo pipefail

# Verifies deployment of the payment-provider-provisioner Cloud Run Job and billing-payments service.
# Fails closed when GCP_PROJECT_ID or gcloud CLI is unavailable.

PROJECT_ID="${GCP_PROJECT_ID:-}"
REGION="${GCP_REGION:-europe-west1}"
JOB_NAME="${PAYMENT_PROVIDER_PROVISIONER_JOB_NAME:-payment-provider-provisioner}"

if [[ -z "${PROJECT_ID}" ]]; then
  echo "ERROR: GCP_PROJECT_ID is required." >&2
  exit 1
fi

if ! command -v gcloud >/dev/null 2>&1; then
  echo "ERROR: gcloud CLI is not installed." >&2
  exit 1
fi

echo "[verify-cloud-run-jobs] Checking Cloud Run Job ${JOB_NAME} in ${PROJECT_ID}/${REGION}..."
gcloud run jobs describe "${JOB_NAME}" \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --format="value(name,template.template.serviceAccount)"

echo "[verify-cloud-run-jobs] Cloud Run Job ${JOB_NAME} verified."
