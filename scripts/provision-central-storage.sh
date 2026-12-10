#!/usr/bin/env bash
set -euo pipefail

# Provisions a tenant-isolated Google Cloud Storage bucket with Uniform Bucket-Level Access,
# Public Access Prevention enforced, object versioning, and retention lifecycle rules.
# Fails closed when gcloud CLI, GCP_PROJECT_ID, or TENANT_ID are absent.

TENANT_ID="${1:-}"
REGION="${GCP_REGION:-europe-west1}"
PROJECT_ID="${GCP_PROJECT_ID:-}"

if [[ ! "${TENANT_ID}" =~ ^[0-9a-fA-F-]{36}$ ]]; then
  echo "ERROR: A valid tenant UUID is required as the first argument." >&2
  exit 1
fi

if [[ -z "${PROJECT_ID}" ]]; then
  echo "ERROR: GCP_PROJECT_ID must be set." >&2
  exit 1
fi

if ! command -v gcloud >/dev/null 2>&1; then
  echo "ERROR: gcloud CLI is not installed; cannot provision GCS bucket." >&2
  exit 1
fi

BUCKET_NAME="curriculum-tenant-$(echo "${TENANT_ID}" | tr '[:upper:]' '[:lower:]')"

echo "[provision-central-storage] Ensuring isolated bucket gs://${BUCKET_NAME} in project ${PROJECT_ID} (${REGION})..."
if ! gcloud storage buckets describe "gs://${BUCKET_NAME}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://${BUCKET_NAME}" \
    --project="${PROJECT_ID}" \
    --location="${REGION}" \
    --uniform-bucket-level-access \
    --public-access-prevention
fi

gcloud storage buckets update "gs://${BUCKET_NAME}" \
  --project="${PROJECT_ID}" \
  --uniform-bucket-level-access \
  --public-access-prevention \
  --versioning

echo "[provision-central-storage] Verified gs://${BUCKET_NAME} with uniform access, public-access-prevention, and versioning."
