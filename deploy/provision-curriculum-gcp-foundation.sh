#!/usr/bin/env bash
#
# Curriculum Server — GCP foundation reconciliation
#
# Project:    curious-subject-477114-e4 (Project Number: 797788066041)
# Region:     europe-west1
# Repository: beresdowds-afk/CurriculumServer- (branch: main)
# Source:     Developer Connect (curriculumserver-github / curriculumserver-repo)
# Authority:  Google Cloud Build (sole CI/CD and governed execution engine)
#
# SAFE DEFAULT: read-only discovery and dry-run reconciliation.
# Direct developer-shell --apply execution is PROHIBITED and fails closed.
# Live mutations (--apply) are accepted ONLY inside an authenticated Google
# Cloud Build controlled-execution build verified by CS-IIME, PIAM, reviewed
# SHA-256 baseline, and explicit human approval.
#
# Canonical Cloud Run runtime identity mappings:
#   curriculum-server             -> cs-frontend-runtime
#   curriculum-flow               -> cf-frontend-runtime
#   unified-backend               -> backend-runtime
#   curriculum-scme               -> scme-runtime (commissioning-gated; untouched here)
#   curriculum-provisioning-agent -> provisioning-agent-runtime (Track 2 prerequisite)
#   curriculum-billing-payments   -> billing-payments-runtime
#
# Canonical Cloud Build & governance identities:
#   Cloud Build service agent     -> service-797788066041@gcp-sa-cloudbuild.iam.gserviceaccount.com (Google-managed)
#   Read-only validation          -> scme-build-validator
#   Application deployment        -> curriculum-ci-deployer (least-privilege)
#   Governed infra provisioning   -> curriculum-infra-provisioner
#   Separate controller           -> provisioning-controller (preserved untouched)
#
# Usage (read-only discovery / dry-run only from operator shells):
#   bash deploy/provision-curriculum-gcp-foundation.sh
#   bash deploy/provision-curriculum-gcp-foundation.sh --dry-run
#   (--apply is restricted to governed Cloud Build execution only)

set -Eeuo pipefail

PROJECT_ID="${PROJECT_ID:-curious-subject-477114-e4}"
EXPECTED_PROJECT_NUMBER="${EXPECTED_PROJECT_NUMBER:-797788066041}"
REGION="${REGION:-europe-west1}"
GITHUB_REPOSITORY="${GITHUB_REPOSITORY:-beresdowds-afk/CurriculumServer-}"
GITHUB_BRANCH="${GITHUB_BRANCH:-main}"
DEVELOPER_CONNECT_CONNECTION="${DEVELOPER_CONNECT_CONNECTION:-curriculumserver-github}"
DEVELOPER_CONNECT_REPO_LINK="${DEVELOPER_CONNECT_REPO_LINK:-curriculumserver-repo}"
ARTIFACT_REPOSITORY="${ARTIFACT_REPOSITORY:-curriculum-registry}"

# Retired legacy GitHub Actions WIF identifiers — strictly READ-ONLY audit targets.
# This script NEVER creates, updates, binds, or deletes legacy WIF resources.
LEGACY_WIF_POOL_ID="github-actions-pool"
LEGACY_WIF_PROVIDER_ID="github-actions-provider"

BACKEND_SERVICE="unified-backend"
BACKEND_RUNTIME_SA="backend-runtime@${PROJECT_ID}.iam.gserviceaccount.com"
SCME_RUNTIME_SA="scme-runtime@${PROJECT_ID}.iam.gserviceaccount.com"
BILLING_PAYMENTS_SERVICE="curriculum-billing-payments"
BILLING_PAYMENTS_RUNTIME_SA="billing-payments-runtime@${PROJECT_ID}.iam.gserviceaccount.com"
CLOUD_BILLING_OPERATOR_SA="cloud-billing-operator@${PROJECT_ID}.iam.gserviceaccount.com"
CI_SA="curriculum-ci-deployer@${PROJECT_ID}.iam.gserviceaccount.com"
VALIDATOR_SA="scme-build-validator@${PROJECT_ID}.iam.gserviceaccount.com"
INFRA_PROVISIONER_SA="curriculum-infra-provisioner@${PROJECT_ID}.iam.gserviceaccount.com"

SCRIPT_REPO_REL_PATH="deploy/provision-curriculum-gcp-foundation.sh"
GOVERNED_META_FILE="${CSIIME_GOVERNED_META_FILE:-/workspace/.governed-script-meta.json}"
GOVERNANCE_BASELINE_FILE="${CSIIME_GOVERNANCE_BASELINE_FILE:-scripts/governance/reviewed-script-baseline.json}"
METADATA_IDENTITY_URL="http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email"

LOGISTICS_TOPICS=(
  curriculum-bus-telemetry
  curriculum-geofence-events
  curriculum-logistics-dead-letter
)
LOGISTICS_SECRETS=(
  curriculum-logistics-gps-provider-config
  curriculum-logistics-notification-provider-config
)
LOGISTICS_QUEUE="curriculum-logistics-notifications"
LOGISTICS_SUBSCRIPTIONS=()
LOGISTICS_SUBSCRIPTIONS_INSPECTED="false"

MODE="dry-run"
DEVCONNECT_STATUS="unknown (not inspected)"
LEGACY_WIF_POOL_STATUS="unknown (not inspected)"
LEGACY_WIF_PROVIDER_STATUS="unknown (not inspected)"
LEGACY_WIF_BINDING_STATUS="unknown (not inspected)"
declare -A LOGISTICS_RESOURCE_STATUS=()
declare -A LOGISTICS_API_STATUS=()
LOGISTICS_IAM_BINDINGS=()

usage() {
  sed -n '2,36p' "$0"
}

for arg in "$@"; do
  case "$arg" in
    --apply) MODE="apply" ;;
    --dry-run) MODE="dry-run" ;;
    --help|-h) usage; exit 0 ;;
    *) echo "ERROR: Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

log() {
  printf '\n[%s] %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*"
}

die() {
  echo "FATAL: $*" >&2
  exit 1
}

run() {
  printf '  +'
  printf ' %q' "$@"
  printf '\n'
  if [[ "$MODE" == "apply" ]]; then
    "$@"
  fi
}

require() {
  command -v "$1" >/dev/null 2>&1 ||
    die "Required command not found: $1"
}

compute_self_sha256() {
  local script_file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$script_file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$script_file" | awk '{print $1}'
  elif command -v node >/dev/null 2>&1; then
    node -e 'const fs=require("node:fs"),c=require("node:crypto");process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "$script_file"
  else
    die "Cannot verify script SHA-256 integrity (sha256sum, shasum, or node required)."
  fi
}

assert_governed_cloud_build_apply_boundary() {
  local active_account="$1"
  local script_self="$2"
  local live_sha=""
  local baseline_path=""
  local baseline_sha=""
  local baseline_risk=""
  local baseline_allowlist=""
  local meta_script=""
  local meta_sha=""
  local meta_op=""
  local meta_mode=""
  local meta_live=""
  local meta_adopt=""
  local meta_decision=""
  local meta_exec_id=""
  local meta_piam=""
  local meta_contract_sha=""
  local meta_approval=""
  local meta_identity=""
  local metadata_email=""

  # 1. Unconditionally reject interactive developer shells / TTYs
  if [[ -t 0 || -t 1 ]]; then
    die "GOVERNED_APPLY_PROHIBITED_IN_DEVELOPER_SHELL: --apply cannot be executed from an interactive developer shell. Submit a CS-IIME + PIAM + human-approved Cloud Build execution through deploy/cloud-build/shell-script-controlled-execution.cloudbuild.yaml."
  fi

  # 2. Require authenticated Google Cloud Build execution context
  if [[ -z "${BUILD_ID:-}" ]]; then
    die "GOVERNED_APPLY_REQUIRES_CLOUD_BUILD: Missing Cloud Build BUILD_ID. Direct shell --apply execution is prohibited."
  fi

  # 3. Require verified CS-IIME contract metadata written by Step 1 of controlled Cloud Build pipeline
  if [[ ! -f "$GOVERNED_META_FILE" ]]; then
    die "GOVERNED_APPLY_MISSING_VERIFIED_CONTRACT: Expected Cloud Build governed metadata '${GOVERNED_META_FILE}' is absent. Direct shell --apply execution is prohibited."
  fi

  meta_script="$(jq -r '.scriptPath // empty' "$GOVERNED_META_FILE")"
  meta_sha="$(jq -r '.liveSha // empty' "$GOVERNED_META_FILE")"
  meta_op="$(jq -r '.operation // empty' "$GOVERNED_META_FILE")"
  meta_mode="$(jq -r '.executionMode // empty' "$GOVERNED_META_FILE")"
  meta_live="$(jq -r '.executeLive // false' "$GOVERNED_META_FILE")"
  meta_adopt="$(jq -r '.adoptVerified // false' "$GOVERNED_META_FILE")"
  meta_decision="$(jq -r '.decisionId // empty' "$GOVERNED_META_FILE")"
  meta_exec_id="$(jq -r '.executionId // empty' "$GOVERNED_META_FILE")"
  meta_piam="$(jq -r '.piamAuthorizationId // empty' "$GOVERNED_META_FILE")"
  meta_contract_sha="$(jq -r '.executionContractSha256 // empty' "$GOVERNED_META_FILE")"
  meta_approval="$(jq -r '.approvalRef // empty' "$GOVERNED_META_FILE")"
  meta_identity="$(jq -r '.execIdentity // empty' "$GOVERNED_META_FILE")"

  [[ "$meta_script" == "$SCRIPT_REPO_REL_PATH" ]] ||
    die "GOVERNED_APPLY_SCRIPT_MISMATCH: Governed metadata scriptPath '${meta_script}' does not match '${SCRIPT_REPO_REL_PATH}'."
  [[ "$meta_op" == "apply" && "$meta_live" == "true" && "$meta_mode" == "LIVE_EXECUTION" ]] ||
    die "GOVERNED_APPLY_MODE_INVALID: Governed metadata must declare operation=apply, executeLive=true, and executionMode=LIVE_EXECUTION."
  [[ "$meta_adopt" == "true" ]] ||
    die "GOVERNED_APPLY_ADOPT_UNVERIFIED: Adopt-before-create verification (adoptVerified=true) is mandatory before --apply."
  [[ -n "$meta_decision" && "$meta_decision" != "UNSET" ]] ||
    die "GOVERNED_APPLY_MISSING_CSIIME_DECISION: CS-IIME decisionId is mandatory."
  [[ -n "$meta_exec_id" && "$meta_exec_id" != "UNSET" ]] ||
    die "GOVERNED_APPLY_MISSING_EXECUTION_ID: CS-IIME executionId is mandatory."
  [[ -n "$meta_piam" && "$meta_piam" != "UNSET" ]] ||
    die "GOVERNED_APPLY_MISSING_PIAM_AUTHORIZATION: PIAM authorization ID is mandatory for CRITICAL foundation mutations."
  [[ "$meta_contract_sha" =~ ^[a-f0-9]{64}$ ]] ||
    die "GOVERNED_APPLY_INVALID_CONTRACT_HASH: Valid 64-char SHA-256 executionContractSha256 is mandatory."
  if [[ -z "$meta_approval" || "$meta_approval" == "UNSET" ||
        "$meta_approval" == "VALIDATION_NO_MUTATION_APPROVAL" ||
        "$meta_approval" == "READ_ONLY_OR_DRY_RUN_NO_APPLY_APPROVAL" ]]; then
    die "GOVERNED_APPLY_HUMAN_APPROVAL_REQUIRED: Explicit human approval reference is mandatory for CRITICAL foundation --apply."
  fi

  # 4. Verify live SHA-256 matches both governed metadata AND reviewed governance baseline
  live_sha="$(compute_self_sha256 "$script_self")"
  [[ "$live_sha" == "$meta_sha" ]] ||
    die "GOVERNED_APPLY_HASH_MISMATCH: Live script SHA-256 (${live_sha}) does not match governed contract SHA-256 (${meta_sha})."

  if [[ -f "$GOVERNANCE_BASELINE_FILE" ]]; then
    baseline_path="$GOVERNANCE_BASELINE_FILE"
  elif [[ -f "/workspace/${GOVERNANCE_BASELINE_FILE}" ]]; then
    baseline_path="/workspace/${GOVERNANCE_BASELINE_FILE}"
  else
    die "GOVERNED_APPLY_BASELINE_MISSING: Reviewed governance baseline '${GOVERNANCE_BASELINE_FILE}' not found."
  fi

  baseline_allowlist="$(jq -r '.isExecutionAllowList' "$baseline_path")"
  [[ "$baseline_allowlist" == "false" ]] ||
    die "GOVERNED_APPLY_INVALID_BASELINE: Governance baseline must declare isExecutionAllowList=false."
  baseline_sha="$(jq -r --arg p "$SCRIPT_REPO_REL_PATH" '.scripts[] | select(.path==$p) | .sha256' "$baseline_path")"
  baseline_risk="$(jq -r --arg p "$SCRIPT_REPO_REL_PATH" '.scripts[] | select(.path==$p) | .risk' "$baseline_path")"
  [[ -n "$baseline_sha" && "$live_sha" == "$baseline_sha" ]] ||
    die "GOVERNED_APPLY_UNREVIEWED_SCRIPT_HASH: Live SHA-256 (${live_sha}) does not match reviewed baseline SHA-256 (${baseline_sha:-missing})."
  [[ "$baseline_risk" == "CRITICAL" ]] ||
    die "GOVERNED_APPLY_INVALID_RISK_CLASS: Expected CRITICAL baseline classification for '${SCRIPT_REPO_REL_PATH}'."

  # 5. Verify authenticated GCP execution identity (reject personal developer accounts, runtime SAs, default SAs)
  if [[ "$active_account" != "$INFRA_PROVISIONER_SA" ]]; then
    die "GOVERNED_APPLY_UNAUTHORIZED_IDENTITY: Active gcloud identity '${active_account}' is not the canonical governed provisioning identity '${INFRA_PROVISIONER_SA}'. Direct developer-account mutations are prohibited."
  fi
  local meta_short="${meta_identity%@*}"
  if [[ "$meta_short" != "curriculum-infra-provisioner" ]]; then
    die "GOVERNED_APPLY_IDENTITY_MISMATCH: Governed metadata execIdentity '${meta_identity}' does not match 'curriculum-infra-provisioner'."
  fi

  # 6. Verify authentic Google Cloud Build runtime metadata server identity (prevents local env-var spoofing)
  if ! command -v curl >/dev/null 2>&1; then
    die "GOVERNED_APPLY_METADATA_VERIFICATION_UNAVAILABLE: curl is required to verify Google Cloud Build workload identity."
  fi
  metadata_email="$(curl -fsS --max-time 3 -H 'Metadata-Flavor: Google' "$METADATA_IDENTITY_URL" 2>/dev/null || true)"
  if [[ -z "$metadata_email" || "$metadata_email" != "$active_account" ]]; then
    die "GOVERNED_APPLY_METADATA_IDENTITY_MISMATCH: Google Cloud Build metadata server identity ('${metadata_email:-unreachable}') could not be verified against '${active_account}'. Refusing --apply outside authentic Cloud Build execution."
  fi

  echo "  [VERIFIED] Governed Cloud Build --apply boundary satisfied (build=${BUILD_ID}, decision=${meta_decision}, piam=${meta_piam}, approval=${meta_approval}, sha256=${live_sha:0:12}...)."
}

require gcloud
require jq

log "Preflight"

ACTIVE_ACCOUNT="$(
  gcloud auth list \
    --filter='status:ACTIVE' \
    --format='value(account)' | head -n 1
)"

[[ -n "$ACTIVE_ACCOUNT" ]] ||
  die "No active gcloud account. Authenticate first."

gcloud projects describe "$PROJECT_ID" \
  --format='value(projectId)' >/dev/null ||
  die "Cannot access target project: $PROJECT_ID"

PROJECT_NUMBER="$(
  gcloud projects describe "$PROJECT_ID" \
    --format='value(projectNumber)'
)"

[[ "$PROJECT_NUMBER" =~ ^[0-9]+$ ]] ||
  die "Could not resolve project number."

CLOUD_BUILD_SERVICE_AGENT="service-${PROJECT_NUMBER}@gcp-sa-cloudbuild.iam.gserviceaccount.com"
DEVELOPER_CONNECT_LINK_RESOURCE="projects/${PROJECT_ID}/locations/${REGION}/connections/${DEVELOPER_CONNECT_CONNECTION}/gitRepositoryLinks/${DEVELOPER_CONNECT_REPO_LINK}"

echo "Active account   : $ACTIVE_ACCOUNT"
echo "Project          : $PROJECT_ID ($PROJECT_NUMBER)"
echo "Region           : $REGION"
echo "Repository       : $GITHUB_REPOSITORY (branch: $GITHUB_BRANCH)"
echo "Developer Connect: $DEVELOPER_CONNECT_CONNECTION / $DEVELOPER_CONNECT_REPO_LINK"
echo "Artifact Registry: $ARTIFACT_REPOSITORY"
echo "Mode             : $MODE"

if [[ "$MODE" == "apply" ]]; then
  assert_governed_cloud_build_apply_boundary "$ACTIVE_ACCOUNT" "$0"
fi

REQUIRED_APIS=(
  artifactregistry.googleapis.com
  cloudbuild.googleapis.com
  cloudresourcemanager.googleapis.com
  developerconnect.googleapis.com
  iam.googleapis.com
  iamcredentials.googleapis.com
  run.googleapis.com
  pubsub.googleapis.com
  cloudtasks.googleapis.com
  secretmanager.googleapis.com
  cloudbilling.googleapis.com
  serviceusage.googleapis.com
)

log "Reconcile required APIs (adopt-before-create)"

for api in "${REQUIRED_APIS[@]}"; do
  if gcloud services list \
      --enabled \
      --project="$PROJECT_ID" \
      --filter="config.name=$api" \
      --format='value(config.name)' | grep -Fxq "$api"; then
    echo "  [PRESENT] $api"
    LOGISTICS_API_STATUS["$api"]="already present"
  else
    echo "  [MISSING] $api"
    run gcloud services enable "$api" \
      --project="$PROJECT_ID"
    if [[ "$MODE" == "apply" ]]; then
      LOGISTICS_API_STATUS["$api"]="enabled"
    else
      LOGISTICS_API_STATUS["$api"]="planned (dry-run)"
    fi
  fi
done

# Adopt-before-create canonical service account inventory.
# Format: "<sa_id>:<policy>:<canonical_description>"
# Policies:
#   - must_exist : Existing production runtime SA; refuse to create/replace if missing
#   - adopt_only : Existing/commissioning-gated SA; report status without creating here
#   - reconcile  : Adopt existing if present; plan creation only if genuinely absent
SERVICE_ACCOUNTS=(
  "cs-frontend-runtime:reconcile:Curriculum Server frontend Cloud Run runtime identity"
  "cf-frontend-runtime:reconcile:Curriculum Flow frontend Cloud Run runtime identity"
  "backend-runtime:must_exist:Unified Backend Cloud Run runtime identity"
  "scme-runtime:adopt_only:Curriculum SCME internal secrets runtime identity (commissioning-gated)"
  "billing-payments-runtime:reconcile:Curriculum Server billing and payments Cloud Run runtime identity"
  "cloud-billing-operator:reconcile:Separately authorized Cloud Billing operator"
  "scme-build-validator:reconcile:Google Cloud Build read-only validation and governance audit identity"
  "curriculum-ci-deployer:reconcile:Google Cloud Build application deployment identity (least-privilege)"
  "curriculum-infra-provisioner:reconcile:CS-IIME governed GCP infrastructure provisioning execution identity"
  "provisioning-agent-runtime:reconcile:Provisioning agent Cloud Run runtime identity (Track 2 prerequisite)"
  "project-factory:reconcile:Customer GCP project factory execution identity (Track 2)"
  "infrastructure-deployer:reconcile:Infrastructure deployment execution identity (Track 2)"
  "domain-manager:reconcile:Domain and DNS management execution identity (Track 2)"
  "provisioning-orchestrator:reconcile:Cloud Workflows orchestration identity (Track 2)"
)

log "Reconcile service accounts (adopt-before-create)"

echo "  [GOOGLE-MANAGED] Cloud Build service agent: ${CLOUD_BUILD_SERVICE_AGENT} (managed by Google; never created by script)"

for item in "${SERVICE_ACCOUNTS[@]}"; do
  IFS=':' read -r sa_id sa_policy sa_desc <<<"$item"
  sa_email="${sa_id}@${PROJECT_ID}.iam.gserviceaccount.com"

  if sa_json="$(gcloud iam service-accounts describe "$sa_email" \
      --project="$PROJECT_ID" --format=json 2>/dev/null)"; then
    observed_name="$(jq -r '.displayName // empty' <<<"$sa_json")"
    echo "  [ADOPT-PRESENT] $sa_email (${observed_name:-no display name})"
    if [[ "$sa_id" == "curriculum-ci-deployer" && "${observed_name,,}" == *"github actions"* ]]; then
      echo "  [DESCRIPTION-DRIFT] $sa_email displayName still references retired GitHub Actions ('${observed_name}'); schedule approved description update to '${sa_desc}'."
    fi
  else
    echo "  [MISSING] $sa_email"
    if [[ "$sa_policy" == "must_exist" ]]; then
      die "Expected existing runtime service account is missing: $sa_email; refusing to create or replace it."
    elif [[ "$sa_policy" == "adopt_only" ]]; then
      echo "  [DEFERRED] $sa_email is commissioning-gated (SCME); refusing automatic creation in foundation script."
    else
      run gcloud iam service-accounts create "$sa_id" \
        --project="$PROJECT_ID" \
        --display-name="$sa_desc" \
        --description="$sa_desc"
    fi
  fi
done

echo
echo "  [PRESERVE] provisioning-controller remains separate and untouched."
echo "  [PRESERVE] SCME (curriculum-scme / scme-runtime) is NOT deployed or commissioned by this script."

log "Reconcile canonical Developer Connect source integration (read-only adopt-before-create)"

# Developer Connect authenticates source repository access ONLY; it is distinct
# from the Cloud Build build execution service account. Never create a duplicate
# connection or repository link if existing canonical resources are valid.
if gcloud developer-connect connections git-repository-links describe "$DEVELOPER_CONNECT_REPO_LINK" \
    --connection="$DEVELOPER_CONNECT_CONNECTION" \
    --location="$REGION" \
    --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "  [ADOPT-PRESENT] Developer Connect link: ${DEVELOPER_CONNECT_LINK_RESOURCE}"
  DEVCONNECT_STATUS="present and adopted (${DEVELOPER_CONNECT_CONNECTION}/${DEVELOPER_CONNECT_REPO_LINK})"
else
  if gcloud developer-connect connections describe "$DEVELOPER_CONNECT_CONNECTION" \
      --location="$REGION" \
      --project="$PROJECT_ID" >/dev/null 2>&1; then
    echo "  [PRESENT-CONNECTION] Connection '${DEVELOPER_CONNECT_CONNECTION}' exists; repository link '${DEVELOPER_CONNECT_REPO_LINK}' could not be confirmed (verify permissions or link name; refusing duplicate creation)."
    DEVCONNECT_STATUS="connection present; repository link unverified (do not duplicate)"
  else
    echo "  [UNVERIFIED] Developer Connect resource '${DEVELOPER_CONNECT_LINK_RESOURCE}' not confirmed via CLI (permission-restricted or gcloud component unavailable; refusing automatic duplicate creation)."
    DEVCONNECT_STATUS="unverified via CLI — inspect manually before any change (do not duplicate)"
  fi
fi

log "Read-only audit of retired legacy GitHub Actions WIF resources (zero creation or binding)"

# GitHub Actions and GitHub Actions WIF are permanently retired architectural
# approaches. This script NEVER creates or modifies WIF pools/providers and
# NEVER grants roles/iam.workloadIdentityUser to GitHub Actions principalSets.
if gcloud iam workload-identity-pools describe "$LEGACY_WIF_POOL_ID" \
    --project="$PROJECT_ID" \
    --location=global >/dev/null 2>&1; then
  echo "  [LEGACY-RETIRED] WIF pool '${LEGACY_WIF_POOL_ID}' still exists in live GCP — requires separately approved retirement process (NOT modified here)."
  LEGACY_WIF_POOL_STATUS="present (legacy retired — requires separately approved retirement)"
else
  echo "  [ABSENT-OR-RESTRICTED] Legacy WIF pool '${LEGACY_WIF_POOL_ID}' not observed (will NOT be created)."
  LEGACY_WIF_POOL_STATUS="not observed (zero creation proposed)"
fi

if gcloud iam workload-identity-pools providers describe \
    "$LEGACY_WIF_PROVIDER_ID" \
    --project="$PROJECT_ID" \
    --location=global \
    --workload-identity-pool="$LEGACY_WIF_POOL_ID" >/dev/null 2>&1; then
  echo "  [LEGACY-RETIRED] WIF provider '${LEGACY_WIF_PROVIDER_ID}' still exists in live GCP — requires separately approved retirement process (NOT modified here)."
  LEGACY_WIF_PROVIDER_STATUS="present (legacy retired — requires separately approved retirement)"
else
  echo "  [ABSENT-OR-RESTRICTED] Legacy WIF provider '${LEGACY_WIF_PROVIDER_ID}' not observed (will NOT be created)."
  LEGACY_WIF_PROVIDER_STATUS="not observed (zero creation proposed)"
fi

if ci_policy_json="$(gcloud iam service-accounts get-iam-policy "$CI_SA" \
    --project="$PROJECT_ID" --format=json 2>/dev/null)"; then
  if jq -e --arg pool "$LEGACY_WIF_POOL_ID" \
      '.bindings[]? | select(.role=="roles/iam.workloadIdentityUser") | .members[]? | contains($pool)' \
      <<<"$ci_policy_json" >/dev/null 2>&1; then
    echo "  [LEGACY-RETIRED] ${CI_SA} still holds legacy roles/iam.workloadIdentityUser binding for '${LEGACY_WIF_POOL_ID}' — schedule separately approved IAM removal."
    LEGACY_WIF_BINDING_STATUS="present on ${CI_SA} (legacy retired — schedule separately approved removal)"
  else
    echo "  [CLEAN] No legacy GitHub Actions WIF binding observed on ${CI_SA}."
    LEGACY_WIF_BINDING_STATUS="absent on ${CI_SA}"
  fi
else
  echo "  [UNVERIFIED] Could not read IAM policy for ${CI_SA} to audit legacy WIF bindings."
  LEGACY_WIF_BINDING_STATUS="unverified (permission or SA inspection unavailable)"
fi

ensure_project_binding() {
  local role="$1"
  local member="$2"
  local policy

  policy="$(gcloud projects get-iam-policy "$PROJECT_ID" --format=json)"

  if jq -e --arg role "$role" --arg member "$member" \
      '.bindings[]? | select(.role==$role and ((.members // []) | index($member)) and (.condition == null))' \
      <<<"$policy" >/dev/null; then
    echo "  [PRESENT] project $role -> $member"
    return
  fi

  if jq -e --arg role "$role" --arg member "$member" \
      '.bindings[]? | select(.role==$role and ((.members // []) | index($member)) and (.condition != null))' \
      <<<"$policy" >/dev/null; then
    die "Conditional project binding exists for $member / $role. Review manually."
  fi

  run gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member="$member" \
    --role="$role" \
    --condition=None
}

ensure_sa_binding() {
  local sa_email="$1"
  local role="$2"
  local member="$3"
  local policy

  policy="$(gcloud iam service-accounts get-iam-policy \
    "$sa_email" --project="$PROJECT_ID" --format=json)"

  if jq -e --arg role "$role" --arg member "$member" \
      '.bindings[]? | select(.role==$role and ((.members // []) | index($member)) and (.condition == null))' \
      <<<"$policy" >/dev/null; then
    echo "  [PRESENT] $sa_email $role -> $member"
    return
  fi

  if jq -e --arg role "$role" --arg member "$member" \
      '.bindings[]? | select(.role==$role and ((.members // []) | index($member)) and (.condition != null))' \
      <<<"$policy" >/dev/null; then
    die "Conditional service-account binding exists for $sa_email / $role / $member."
  fi

  run gcloud iam service-accounts add-iam-policy-binding "$sa_email" \
    --project="$PROJECT_ID" \
    --role="$role" \
    --member="$member"
}

ensure_service_binding() {
  local service="$1"
  local role="$2"
  local member="$3"
  local policy

  policy="$(gcloud run services get-iam-policy "$service" \
    --project="$PROJECT_ID" \
    --region="$REGION" \
    --format=json)"

  if jq -e --arg role "$role" --arg member "$member" \
      '.bindings[]? | select(.role==$role and ((.members // []) | index($member)) and (.condition == null))' \
      <<<"$policy" >/dev/null; then
    echo "  [PRESENT] Cloud Run $service $role -> $member"
    return
  fi

  if jq -e --arg role "$role" --arg member "$member" \
      '.bindings[]? | select(.role==$role and ((.members // []) | index($member)) and (.condition != null))' \
      <<<"$policy" >/dev/null; then
    die "Conditional Cloud Run binding exists for $service / $role / $member."
  fi

  run gcloud run services add-iam-policy-binding "$service" \
    --project="$PROJECT_ID" \
    --region="$REGION" \
    --role="$role" \
    --member="$member"
}

ensure_repository_binding() {
  local repository="$1"
  local role="$2"
  local member="$3"
  local policy

  if ! gcloud artifacts repositories describe "$repository" \
      --project="$PROJECT_ID" \
      --location="$REGION" >/dev/null 2>&1; then
    echo "  [PENDING] Repository IAM binding after repository creation"
    run gcloud artifacts repositories add-iam-policy-binding "$repository" \
      --project="$PROJECT_ID" \
      --location="$REGION" \
      --role="$role" \
      --member="$member"
    return
  fi

  policy="$(gcloud artifacts repositories get-iam-policy "$repository" \
    --project="$PROJECT_ID" \
    --location="$REGION" \
    --format=json)"

  if jq -e --arg role "$role" --arg member "$member" \
      '.bindings[]? | select(.role==$role and ((.members // []) | index($member)) and (.condition == null))' \
      <<<"$policy" >/dev/null; then
    echo "  [PRESENT] Repository $repository $role -> $member"
    return
  fi

  if jq -e --arg role "$role" --arg member "$member" \
      '.bindings[]? | select(.role==$role and ((.members // []) | index($member)) and (.condition != null))' \
      <<<"$policy" >/dev/null; then
    die "Conditional repository binding exists for $repository / $role / $member."
  fi

  run gcloud artifacts repositories add-iam-policy-binding "$repository" \
    --project="$PROJECT_ID" \
    --location="$REGION" \
    --role="$role" \
    --member="$member"
}

log "Reconcile least-privilege Cloud Build deployer permissions on frontend services"

CI_MEMBER="serviceAccount:${CI_SA}"

for service in curriculum-server curriculum-flow; do
  ensure_service_binding "$service" \
    "roles/run.developer" \
    "$CI_MEMBER"
done

RUNTIME_SAS=(
  "cs-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com"
  "cf-frontend-runtime@${PROJECT_ID}.iam.gserviceaccount.com"
)

log "Reconcile narrow Cloud Build actAs on frontend runtime identities"

for runtime_sa in "${RUNTIME_SAS[@]}"; do
  ensure_sa_binding "$runtime_sa" \
    "roles/iam.serviceAccountUser" \
    "$CI_MEMBER"
done

echo "  [BOUNDARY] scme-build-validator receives zero Cloud Run deploy, Artifact Registry write, or Secret Manager permissions."
echo "  [BOUNDARY] unified-backend / curriculum-scme actAs and Cloud Build logging grants remain separately authorized prerequisites."

log "Reconcile Artifact Registry (adopt-before-create)"

if gcloud artifacts repositories describe "$ARTIFACT_REPOSITORY" \
    --project="$PROJECT_ID" \
    --location="$REGION" >/dev/null 2>&1; then
  echo "  [ADOPT-PRESENT] $ARTIFACT_REPOSITORY ($REGION)"
else
  echo "  [MISSING] $ARTIFACT_REPOSITORY ($REGION)"

  run gcloud artifacts repositories create "$ARTIFACT_REPOSITORY" \
    --project="$PROJECT_ID" \
    --location="$REGION" \
    --repository-format=docker \
    --description="Curriculum Server container images"
fi
ensure_repository_binding "$ARTIFACT_REPOSITORY" \
  "roles/artifactregistry.writer" \
  "serviceAccount:${CI_SA}"

record_logistics_status() {
  local kind="$1"
  local name="$2"
  local state="$3"
  LOGISTICS_RESOURCE_STATUS["${kind}:${name}"]="$state"
}

logistics_status() {
  local kind="$1"
  local name="$2"
  printf '%s' "${LOGISTICS_RESOURCE_STATUS["${kind}:${name}"]:-pending}"
}

ensure_pubsub_topic() {
  local topic="$1"
  local topic_json
  local retention
  if topic_json="$(gcloud pubsub topics describe "$topic" \
      --project="$PROJECT_ID" --format=json 2>/dev/null)"; then
    retention="$(jq -r '.messageRetentionDuration // ""' <<<"$topic_json")"
    if [[ "$retention" == "604800s" ]]; then
      echo "  [PRESENT] Pub/Sub topic $topic (seven-day retention verified)"
      record_logistics_status topic "$topic" "already present; seven-day retention verified"
    else
      echo "  [UPDATE] Pub/Sub topic $topic retention is ${retention:-unset}"
      run gcloud pubsub topics update "$topic" \
        --project="$PROJECT_ID" \
        --message-retention-duration=604800s
      if [[ "$MODE" == "apply" ]]; then
        record_logistics_status topic "$topic" "seven-day retention reconciled"
      else
        record_logistics_status topic "$topic" "seven-day retention pending (dry-run)"
      fi
    fi
    return
  fi

  echo "  [MISSING] Pub/Sub topic $topic"
  run gcloud pubsub topics create "$topic" \
    --project="$PROJECT_ID" \
    --message-retention-duration=604800s
  if [[ "$MODE" == "apply" ]]; then
    record_logistics_status topic "$topic" "newly created"
  else
    record_logistics_status topic "$topic" "pending creation (dry-run)"
  fi
}

ensure_resource_iam_binding() {
  local policy="$1"
  local role="$2"
  local member="$3"
  local resource="$4"

  if jq -e --arg role "$role" --arg member "$member" \
      '.bindings[]? | select(.role==$role and ((.members // []) | index($member)) and (.condition == null))' \
      <<<"$policy" >/dev/null; then
    echo "  [PRESENT] $resource $role -> $member"
    LOGISTICS_IAM_BINDINGS+=("$resource: $role -> $member (already present)")
    return 0
  fi

  if jq -e --arg role "$role" --arg member "$member" \
      '.bindings[]? | select(.role==$role and ((.members // []) | index($member)) and (.condition != null))' \
      <<<"$policy" >/dev/null; then
    die "Conditional binding exists for $resource / $role / $member. Review manually."
  fi
  return 1
}

ensure_topic_iam_binding() {
  local topic="$1"
  local role="$2"
  local member="$3"
  local policy
  local resource="Pub/Sub topic $topic"

  if ! gcloud pubsub topics describe "$topic" \
      --project="$PROJECT_ID" >/dev/null 2>&1; then
    echo "  [PENDING] $resource IAM after topic creation"
    run gcloud pubsub topics add-iam-policy-binding "$topic" \
      --project="$PROJECT_ID" \
      --role="$role" \
      --member="$member" \
      --condition=None
    LOGISTICS_IAM_BINDINGS+=("$resource: $role -> $member (pending)")
    return
  fi

  policy="$(gcloud pubsub topics get-iam-policy "$topic" \
    --project="$PROJECT_ID" --format=json)"
  if ensure_resource_iam_binding "$policy" "$role" "$member" "$resource"; then
    return
  fi
  run gcloud pubsub topics add-iam-policy-binding "$topic" \
    --project="$PROJECT_ID" \
    --role="$role" \
    --member="$member" \
    --condition=None
  LOGISTICS_IAM_BINDINGS+=("$resource: $role -> $member")
}

ensure_cloud_tasks_queue() {
  local queue="$1"
  local queue_json
  local max_attempts
  local min_backoff
  local max_backoff
  local max_concurrent
  local max_rate

  if ! queue_json="$(gcloud tasks queues describe "$queue" \
      --project="$PROJECT_ID" --location="$REGION" \
      --format=json 2>/dev/null)"; then
    echo "  [MISSING] Cloud Tasks queue $queue ($REGION)"
    run gcloud tasks queues create "$queue" \
      --project="$PROJECT_ID" \
      --location="$REGION" \
      --max-attempts=10 \
      --min-backoff=10s \
      --max-backoff=3600s \
      --max-concurrent-dispatches=10 \
      --max-dispatches-per-second=5
    if [[ "$MODE" == "apply" ]]; then
      record_logistics_status queue "$queue" "newly created"
    else
      record_logistics_status queue "$queue" "pending creation (dry-run)"
    fi
    return
  fi

  max_attempts="$(jq -r '.retryConfig.maxAttempts // 0' <<<"$queue_json")"
  min_backoff="$(jq -r '.retryConfig.minBackoff // ""' <<<"$queue_json")"
  max_backoff="$(jq -r '.retryConfig.maxBackoff // ""' <<<"$queue_json")"
  max_concurrent="$(jq -r '.rateLimits.maxConcurrentDispatches // 0' <<<"$queue_json")"
  max_rate="$(jq -r '.rateLimits.maxDispatchesPerSecond // 0' <<<"$queue_json")"

  if [[ "$max_attempts" == "10" && "$min_backoff" == "10s" &&
        "$max_backoff" == "3600s" && "$max_concurrent" == "10" &&
        "$max_rate" == "5" ]]; then
    echo "  [PRESENT] Cloud Tasks queue $queue has requested settings"
    record_logistics_status queue "$queue" "already present; settings verified"
    return
  fi

  echo "  [UPDATE] Cloud Tasks queue $queue settings differ"
  run gcloud tasks queues update "$queue" \
    --project="$PROJECT_ID" \
    --location="$REGION" \
    --max-attempts=10 \
    --min-backoff=10s \
    --max-backoff=3600s \
    --max-concurrent-dispatches=10 \
    --max-dispatches-per-second=5
  if [[ "$MODE" == "apply" ]]; then
    record_logistics_status queue "$queue" "settings reconciled"
  else
    record_logistics_status queue "$queue" "settings reconciliation pending (dry-run)"
  fi
}

ensure_queue_iam_binding() {
  local queue="$1"
  local role="$2"
  local member="$3"
  local policy
  local resource="Cloud Tasks queue $queue"

  if ! gcloud tasks queues describe "$queue" \
      --project="$PROJECT_ID" --location="$REGION" >/dev/null 2>&1; then
    echo "  [PENDING] $resource IAM after queue creation"
    run gcloud tasks queues add-iam-policy-binding "$queue" \
      --project="$PROJECT_ID" \
      --location="$REGION" \
      --role="$role" \
      --member="$member" \
      --condition=None
    LOGISTICS_IAM_BINDINGS+=("$resource: $role -> $member (pending)")
    return
  fi

  policy="$(gcloud tasks queues get-iam-policy "$queue" \
    --project="$PROJECT_ID" --location="$REGION" --format=json)"
  if ensure_resource_iam_binding "$policy" "$role" "$member" "$resource"; then
    return
  fi
  run gcloud tasks queues add-iam-policy-binding "$queue" \
    --project="$PROJECT_ID" \
    --location="$REGION" \
    --role="$role" \
    --member="$member" \
    --condition=None
  LOGISTICS_IAM_BINDINGS+=("$resource: $role -> $member")
}

ensure_secret() {
  local secret="$1"
  if gcloud secrets describe "$secret" \
      --project="$PROJECT_ID" >/dev/null 2>&1; then
    echo "  [PRESENT] Secret Manager secret $secret"
    record_logistics_status secret "$secret" "already present"
    return
  fi

  echo "  [MISSING] Secret Manager secret $secret"
  run gcloud secrets create "$secret" \
    --project="$PROJECT_ID" \
    --replication-policy=automatic
  if [[ "$MODE" == "apply" ]]; then
    record_logistics_status secret "$secret" "newly created"
  else
    record_logistics_status secret "$secret" "pending creation (dry-run)"
  fi
}

ensure_secret_iam_binding() {
  local secret="$1"
  local role="$2"
  local member="$3"
  local policy
  local resource="Secret Manager secret $secret"

  if ! gcloud secrets describe "$secret" \
      --project="$PROJECT_ID" >/dev/null 2>&1; then
    echo "  [PENDING] $resource IAM after secret creation"
    run gcloud secrets add-iam-policy-binding "$secret" \
      --project="$PROJECT_ID" \
      --role="$role" \
      --member="$member" \
      --condition=None
    LOGISTICS_IAM_BINDINGS+=("$resource: $role -> $member (pending)")
    return
  fi

  policy="$(gcloud secrets get-iam-policy "$secret" \
    --project="$PROJECT_ID" --format=json)"
  if ensure_resource_iam_binding "$policy" "$role" "$member" "$resource"; then
    return
  fi
  run gcloud secrets add-iam-policy-binding "$secret" \
    --project="$PROJECT_ID" \
    --role="$role" \
    --member="$member" \
    --condition=None
  LOGISTICS_IAM_BINDINGS+=("$resource: $role -> $member")
}

log "Verify existing unified-backend runtime identity"

BACKEND_SERVICE_JSON="$(gcloud run services describe "$BACKEND_SERVICE" \
  --project="$PROJECT_ID" --region="$REGION" --format=json 2>/dev/null)" ||
  die "Cloud Run service $BACKEND_SERVICE does not exist in $REGION; refusing logistics provisioning."
DEPLOYED_BACKEND_RUNTIME_SA="$(jq -r \
  '.spec.template.spec.serviceAccountName // .template.serviceAccount // empty' \
  <<<"$BACKEND_SERVICE_JSON")"
[[ "$DEPLOYED_BACKEND_RUNTIME_SA" == "$BACKEND_RUNTIME_SA" ]] ||
  die "Cloud Run service $BACKEND_SERVICE uses runtime identity '${DEPLOYED_BACKEND_RUNTIME_SA:-<unset>}' instead of $BACKEND_RUNTIME_SA; refusing to change it."
echo "  [VALID] $BACKEND_SERVICE -> $DEPLOYED_BACKEND_RUNTIME_SA"

log "Reconcile Campus Logistics resources"

for topic in "${LOGISTICS_TOPICS[@]}"; do
  ensure_pubsub_topic "$topic"
done

# No backend event-consumer endpoints are implemented and verified yet.
# Therefore, do not create subscriptions that would retry against absent handlers.
echo "  [DEFERRED] Processing subscriptions: no verified backend consumer endpoints."
if [[ "${LOGISTICS_API_STATUS[pubsub.googleapis.com]:-}" == "planned (dry-run)" ]]; then
  echo "  [PENDING] Existing subscriptions cannot be inspected until Pub/Sub API is enabled."
else
  PUBSUB_SUBSCRIPTIONS_JSON="$(gcloud pubsub subscriptions list \
    --project="$PROJECT_ID" --format=json)" ||
    die "Could not inspect Pub/Sub subscriptions in project $PROJECT_ID."
  LOGISTICS_SUBSCRIPTIONS_INSPECTED="true"
  for topic in "${LOGISTICS_TOPICS[@]}"; do
    while IFS= read -r subscription; do
      [[ -n "$subscription" ]] && LOGISTICS_SUBSCRIPTIONS+=("$subscription")
    done < <(jq -r --arg topic "projects/${PROJECT_ID}/topics/${topic}" \
      '.[]? | select(.topic==$topic) | .name | split("/")[-1]' \
      <<<"$PUBSUB_SUBSCRIPTIONS_JSON")
  done
  if ((${#LOGISTICS_SUBSCRIPTIONS[@]})); then
    printf '  [PRESENT] Existing subscriptions on logistics topics: %s\n' \
      "$(IFS=', '; echo "${LOGISTICS_SUBSCRIPTIONS[*]}")"
    echo "  [DEFERRED] Existing subscription consumers are not assumed or granted access."
  else
    echo "  [NONE] No existing subscriptions found on logistics topics."
  fi
fi

for secret in "${LOGISTICS_SECRETS[@]}"; do
  ensure_secret "$secret"
done

log "Reconcile read-only Cloud Billing visibility"

ensure_project_binding \
  "roles/billing.viewer" \
  "serviceAccount:${BILLING_PAYMENTS_RUNTIME_SA}"

echo "  [BOUNDARY] ${BILLING_PAYMENTS_RUNTIME_SA} receives billing.viewer only."
echo "  [BOUNDARY] ${CLOUD_BILLING_OPERATOR_SA} receives no billing role from this script."
echo "  [BOUNDARY] No billing.admin role is granted to the payments runtime."

ensure_cloud_tasks_queue "$LOGISTICS_QUEUE"

log "Reconcile backend resource-level IAM"

BACKEND_MEMBER="serviceAccount:${BACKEND_RUNTIME_SA}"
ensure_topic_iam_binding "curriculum-bus-telemetry" \
  "roles/pubsub.publisher" "$BACKEND_MEMBER"
ensure_topic_iam_binding "curriculum-geofence-events" \
  "roles/pubsub.publisher" "$BACKEND_MEMBER"
ensure_queue_iam_binding "$LOGISTICS_QUEUE" \
  "roles/cloudtasks.enqueuer" "$BACKEND_MEMBER"
for secret in "${LOGISTICS_SECRETS[@]}"; do
  ensure_secret_iam_binding "$secret" \
    "roles/secretmanager.secretAccessor" "$BACKEND_MEMBER"
done

for api in pubsub.googleapis.com cloudtasks.googleapis.com secretmanager.googleapis.com; do
  echo "  [API] $api: ${LOGISTICS_API_STATUS["$api"]:-already enabled}"
done

log "Read-only Cloud Run service inventory"

gcloud run services list \
  --project="$PROJECT_ID" \
  --region="$REGION" \
  --format='table(metadata.name,status.latestReadyRevisionName)' || true

log "Read-only Cloud Run job inventory"

gcloud run jobs list \
  --project="$PROJECT_ID" \
  --region="$REGION" \
  --format='table(metadata.name)' || true

log "Read-only Cloud Workflows inventory"

gcloud workflows list \
  --project="$PROJECT_ID" \
  --location="$REGION" \
  --format='table(name,state)' || true

log "Read-only Cloud Build trigger inventory"

gcloud builds triggers list \
  --project="$PROJECT_ID" \
  --region="$REGION" \
  --format='table(name,disabled,serviceAccount)' || true

cat <<REPORT

============================================================
CURRICULUM SERVER FOUNDATION RECONCILIATION
============================================================

Project:                  ${PROJECT_ID}
Project number:           ${PROJECT_NUMBER}
Region:                   ${REGION}
Active account:           ${ACTIVE_ACCOUNT}
Mode:                     ${MODE}

SOURCE & CI/CD AUTHORITY (GOOGLE CLOUD BUILD ONLY)
--------------------------------------------------
GitHub repository:        ${GITHUB_REPOSITORY} (branch: ${GITHUB_BRANCH})
Developer Connect link:   ${DEVELOPER_CONNECT_LINK_RESOURCE}
Developer Connect status: ${DEVCONNECT_STATUS}
Cloud Build service agent:${CLOUD_BUILD_SERVICE_AGENT}
Validation SA:            ${VALIDATOR_SA}
Deployer SA:              ${CI_SA}
Infra provisioning SA:    ${INFRA_PROVISIONER_SA}
Artifact Registry:        ${ARTIFACT_REPOSITORY}

RETIRED LEGACY GITHUB ACTIONS WIF AUDIT (ZERO CREATION)
-------------------------------------------------------
Legacy WIF pool:          ${LEGACY_WIF_POOL_ID} — ${LEGACY_WIF_POOL_STATUS}
Legacy WIF provider:      ${LEGACY_WIF_PROVIDER_ID} — ${LEGACY_WIF_PROVIDER_STATUS}
Legacy WIF IAM binding:   ${LEGACY_WIF_BINDING_STATUS}
Retirement policy:        GitHub Actions WIF is retired; live cleanup requires separate human approval.

CAMPUS LOGISTICS RESOURCES
--------------------------
Backend service:          ${BACKEND_SERVICE}
Runtime identity:         ${BACKEND_RUNTIME_SA}
Pub/Sub topics:
$(for topic in "${LOGISTICS_TOPICS[@]}"; do printf '  - %s: %s\n' "$topic" "$(logistics_status topic "$topic")"; done)
Pub/Sub subscriptions:
$(if ((${#LOGISTICS_SUBSCRIPTIONS[@]})); then printf '  - %s (existing; consumer not verified)\n' "${LOGISTICS_SUBSCRIPTIONS[@]}"; elif [[ "$LOGISTICS_SUBSCRIPTIONS_INSPECTED" == "true" ]]; then echo '  - None found on logistics topics; creation deferred pending verified endpoints.'; else echo '  - Not inspected because Pub/Sub API is not yet enabled; creation deferred pending verified endpoints.'; fi)
Cloud Tasks queue:
  - ${LOGISTICS_QUEUE} (${REGION}): $(logistics_status queue "$LOGISTICS_QUEUE")
  - Attempts/backoff/concurrency/rate: 10 / 10s-3600s / 10 / 5 per second
Secret Manager containers:
$(for secret in "${LOGISTICS_SECRETS[@]}"; do printf '  - %s: %s\n' "$secret" "$(logistics_status secret "$secret")"; done)
Logistics APIs:
$(for api in pubsub.googleapis.com cloudtasks.googleapis.com secretmanager.googleapis.com; do printf '  - %s: %s\n' "$api" "${LOGISTICS_API_STATUS["$api"]:-already enabled}"; done)
Backend resource-level IAM:
$(if ((${#LOGISTICS_IAM_BINDINGS[@]})); then printf '  - %s\n' "${LOGISTICS_IAM_BINDINGS[@]}"; else echo '  - Required bindings already present.'; fi)
  - No Pub/Sub subscriber role: no processing subscriptions are currently verified.
  - No dead-letter publisher role: backend failure-event publishing is not yet implemented.

CANONICAL CLOUD RUN IDENTITY MAPPINGS
-------------------------------------
curriculum-server             -> cs-frontend-runtime
curriculum-flow               -> cf-frontend-runtime
unified-backend               -> backend-runtime
curriculum-scme               -> scme-runtime (commissioning-gated; untouched)
curriculum-provisioning-agent -> provisioning-agent-runtime (Track 2 prerequisite)

SECURITY BOUNDARIES
-------------------
- Direct developer-shell --apply is rejected; live mutations require CS-IIME, PIAM,
  reviewed baseline SHA-256, human approval, and authentic Google Cloud Build runtime.
- provisioning-controller remains separate and untouched.
- No privileged project roles granted to project-factory, infrastructure-deployer,
  domain-manager, or provisioning-orchestrator.
- No GitHub Actions WIF pools, providers, or workloadIdentityUser bindings are created.
- No customer project creation, billing association, or SCME deployment.
- No Cloud Run service/job deployment, Workflow creation, DNS, Cloud SQL, bucket,
  or secret-version mutation.
- No deletion or replacement of existing resources.

============================================================
REPORT
