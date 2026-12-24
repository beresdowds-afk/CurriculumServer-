#!/usr/bin/env bash
# ==============================================================================
# Curriculum Server — Central Shell Script Governance, Classification & Control
# ==============================================================================
# Purpose:
#   1. Discover every `.sh` file in the repository automatically.
#   2. Classify recognised scripts using explicit policy definitions.
#   3. Compute deterministic SHA-256 content hashes for tamper/drift detection.
#   4. Detect new, renamed, deleted, or modified scripts against a reviewed
#      baseline manifest (--baseline FILE).
#   5. Block any unclassified script (fail closed).
#   6. Generate human-readable (Markdown/text) and machine-readable (TSV/JSON)
#      assessment registries with individual implementation controls.
#
# Governance Invariants:
#   - NEVER executes any target shell script.
#   - Generated registries are ASSESSMENT METADATA ONLY — NEVER an unrestricted
#     execution allow-list.
#   - Execution eligibility and approval enforcement belong exclusively to CS-IIME.
#   - Provisioning readiness belongs exclusively to CFIPRE.
#   - Automated and controlled execution belong exclusively to Google Cloud Build.
# ==============================================================================

set -euo pipefail

SCRIPT_VERSION="2.0.0"
REPO_ROOT="."
OUT_DIR="artifacts/shell-script-governance"
BASELINE_FILE=""
COMMAND="audit"
TARGET_SCRIPT=""
STRICT_MANUAL_REVIEW=0

usage() {
  cat <<'EOF'
Usage:
  scripts/governance/shell-script-governance.sh [audit|check|list|classify <path>|hash <path>] [options]

Commands:
  audit               Discover all *.sh scripts, compute SHA-256 hashes, check drift,
                      and write Markdown, TSV, JSON, and summary reports (default).
  check               Verify all *.sh scripts are classified and (with --baseline)
                      free of content hash or inventory drift. Exits non-zero on
                      unclassified scripts or drift.
  list                Print discovered repository *.sh scripts (sorted).
  classify <path>     Print explicit policy classification and SHA-256 for one script.
  hash <path>         Print deterministic SHA-256 hex digest for one script.

Options:
  --repo-root DIR     Repository root to scan (default: current directory).
  --out-dir DIR       Output directory for audit reports
                      (default: artifacts/shell-script-governance).
  --baseline FILE     Optional reviewed baseline TSV/JSON file for drift detection
                      (e.g. scripts/governance/reviewed-script-baseline.json).
  --strict-review     Also fail with exit code 3 if any script requires manual review.
  -h, --help          Show this help text.

Exit Codes:
  0  All scripts classified and (if baseline supplied) zero drift detected.
  1  Usage error, missing target file, or invalid baseline file.
  2  Governance gate failed: unclassified script(s) or baseline drift detected.
  3  Manual review gate failed (only when --strict-review is specified).
EOF
}

while (($#)); do
  case "$1" in
    audit|check|list)
      COMMAND="$1"
      shift
      ;;
    classify|hash)
      COMMAND="$1"
      shift
      if (($# == 0)); then
        echo "Error: '$COMMAND' requires a script path." >&2
        exit 1
      fi
      TARGET_SCRIPT="$1"
      shift
      ;;
    --repo-root)
      shift
      REPO_ROOT="${1:-}"
      shift || true
      ;;
    --out-dir)
      shift
      OUT_DIR="${1:-}"
      shift || true
      ;;
    --baseline)
      shift
      BASELINE_FILE="${1:-}"
      shift || true
      ;;
    --strict-review)
      STRICT_MANUAL_REVIEW=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -z "${REPO_ROOT}" || ! -d "${REPO_ROOT}" ]]; then
  echo "Error: invalid --repo-root '${REPO_ROOT}'." >&2
  exit 1
fi

REPO_ROOT_ABS="$(cd "${REPO_ROOT}" && pwd)"

sha256_file() {
  local file_path="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file_path" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file_path" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file_path" | awk '{print $NF}'
  else
    echo "Error: no SHA-256 utility (sha256sum, shasum, openssl) available." >&2
    exit 1
  fi
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

# Explicit policy registry (12 pipe-delimited fields):
#   1:category
#   2:risk
#   3:auto_exec_policy
#   4:approval_required
#   5:allowed_env
#   6:execution_identity
#   7:database_provider_rule
#   8:adopt_before_create
#   9:remediation_status
#  10:conflict_status
#  11:controls
#  12:notes
policy_for() {
  local rel_path="$1"
  case "$rel_path" in
    scripts/governance/shell-script-governance.sh)
      echo "GOVERNANCE_UTILITY|LOW|CLOUD_BUILD_READ_ONLY_AUDIT|NO|CI_STAGING_PROD|cloudbuild-governance-sa|NONE|READ_ONLY|COMPLIANT|NONE|Read-only inventory, classification, SHA-256 hash, and baseline drift checker; never executes target scripts.|Central repository shell-script governance utility. Output registry is assessment metadata only, never an execution allow-list."
      ;;
    deploy/provision-curriculum-gcp-foundation.sh)
      echo "GCP_FOUNDATION_PROVISIONING|CRITICAL|MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED|YES_HUMAN_AND_CSIIME|STAGING_AND_PROD_APPROVED|curriculum-infra-provisioner|NONE|REQUIRED_EXISTING_GUARDED|COMPLIANT_WITH_SAFEGUARDS|NONE|Adopt-before-create required; dry-run default mandatory before apply; --apply strictly blocked outside governed Google Cloud Build controlled single-script execution (rejects TTYs, requires BUILD_ID, governed metadata JSON, live SHA-256 baseline match, and verified curriculum-infra-provisioner GCE metadata identity); Developer Connect (curriculumserver-github/curriculumserver-repo) inspected read-only; retired GitHub Actions WIF audited read-only with zero creation or binding.|Reconciled GCP foundation script. Mutates GCP project foundation, APIs, Artifact Registry, Pub/Sub, Cloud Tasks, and Secret Manager containers exclusively through CS-IIME + PIAM + Cloud Build controlled execution; never creates or binds retired GitHub Actions WIF."
      ;;
    deploy/provision-postgresql-databases.sh)
      echo "DATABASE_INFRASTRUCTURE_AND_MIGRATION|CRITICAL|MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED|YES_HUMAN_AND_CSIIME|STAGING_AND_PROD_APPROVED|curriculum-migration-worker|SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY|REQUIRED_EXISTING_GUARDED|REMEDIATION_REQUIRED|OVERLAP_AND_NAMING_CONFLICT|Defaults to --mode=supabase-postgres --dry-run; Cloud SQL mode only for explicitly approved dedicated/standalone deployments; separate MIGRATION_DATABASE_URL required; reconcile 10 schemas and Forced RLS before any apply.|Canonical platform DB/schema/role/migration script. Known conflicts: (1) overlaps with deploy/deploy-central-curriculum-textbook-databases.sh; (2) defaults CLOUD_SQL_INSTANCE=curriculum-postgres-prod vs curriculum-postgres-primary in CS-IIME IAM spec."
      ;;
    deploy/deploy-central-curriculum-textbook-databases.sh)
      echo "CENTRAL_CURRICULUM_TEXTBOOK_DATABASE|CRITICAL|BLOCKED_UNTIL_OVERLAP_RESOLVED|YES_HUMAN_AND_CSIIME|MANUAL_REVIEW_ONLY|curriculum-migration-worker|SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY|REQUIRED_EXISTING_GUARDED|REMEDIATION_REQUIRED|OVERLAP_CONFLICT_WITH_PROVISION_POSTGRESQL|BLOCKED from automatic production execution until overlap with deploy/provision-postgresql-databases.sh is resolved; lacks explicit supabase-postgres guard and permits PGHOST/PGPASSWORD fallback.|Duplicates central_curriculum/central_textbooks schema provisioning, migrations, and NERDC baseline seeding already owned by deploy/provision-postgresql-databases.sh."
      ;;
    deploy/deploy-billing-payments.sh)
      echo "CLOUD_RUN_SERVICE_DEPLOYMENT|HIGH|MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED|YES_HUMAN_AND_CSIIME|STAGING_AND_PROD_APPROVED|curriculum-ci-deployer|NONE|REQUIRED_EXISTING_GUARDED|REMEDIATION_REQUIRED|NONE|Must execute exclusively through Cloud Build with explicit service-account verification and immutable digest; remove :latest secret refs and review IAM policy bindings before automated apply; keep BILLING_PAYMENTS_ENABLED=false until explicitly approved.|Deploys isolated billing-payments & payment-provider-provisioner Cloud Run services with interactive confirmation and Secret Manager/IAM bindings."
      ;;
    scripts/provision-central-storage.sh)
      echo "INFRASTRUCTURE_STORAGE_PROVISIONING|HIGH|MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED|YES_HUMAN_AND_CSIIME|STAGING_AND_PROD_APPROVED|curriculum-infra-provisioner|NONE|REQUIRED_EXISTING_GUARDED|REMEDIATION_REQUIRED|NONE|Adopts existing GCS bucket before create; enforce UBLA, PAP, versioning; REMEDIATION REQUIRED: add --dry-run preview before gcloud storage buckets update and inspect retention/CORS before mutating.|Orchestrator-requestable via CFIPRE + CS-IIME -> Cloud Build. Mutates bucket metadata unconditionally because --dry-run is not yet implemented."
      ;;
    scripts/provision-cf-hr.sh)
      echo "FEATURE_PROVISIONING_CF_HR|HIGH|CONTROLLED_DRY_RUN_OR_APPROVED_APPLY|YES_FOR_APPLY_NO_FOR_DRY_RUN|STAGING_AND_PROD_APPROVED|curriculum-migration-worker|SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY|REQUIRED_EXISTING_GUARDED|COMPLIANT_WITH_SAFEGUARDS|NONE|CFIPRE readiness mandatory before request; enforces MIGRATION_DATABASE_URL != DATABASE_URL; --dry-run and --tests-only permitted for validation; apply requires CS-IIME + human approval and DB provider match.|Provisions Curriculum Flow HR schema migrations (038-043) and optional acceptance verification."
      ;;
    scripts/provision-sirat-auth.sh)
      echo "FEATURE_PROVISIONING_SIRAT_AUTH|HIGH|CONTROLLED_DRY_RUN_OR_APPROVED_APPLY|YES_FOR_APPLY_NO_FOR_DRY_RUN|STAGING_AND_PROD_APPROVED|curriculum-migration-worker|SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY|REQUIRED_EXISTING_GUARDED|COMPLIANT_WITH_SAFEGUARDS|NONE|CFIPRE readiness mandatory before request; enforces MIGRATION_DATABASE_URL != DATABASE_URL; --dry-run and --tests-only permitted for validation; apply requires CS-IIME + human approval and DB provider match.|Provisions School Instance Auth (SIRAT) migrations (033-037) and auth acceptance tests."
      ;;
    scripts/provision-tenant-db.sh)
      echo "TENANT_DATABASE_PROVISIONING|HIGH|DRY_RUN_ONLY_AUTOMATIC_APPLY_REQUIRES_APPROVAL|YES_FOR_APPLY_NO_FOR_DRY_RUN|STAGING_AND_PROD_APPROVED|curriculum-migration-worker|SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY|REQUIRED_EXISTING_GUARDED|REMEDIATION_REQUIRED|NONE|CRITICAL: Non-dry-run mode executes ./scripts/run-migrations.sh (mutating SQL)! Only --dry-run is read-only; mutating runs require CFIPRE readiness, CS-IIME + human migration approval, separate MIGRATION_DATABASE_URL, and explicit DB provider binding.|Prepares/verifies tenant database and invokes run-migrations.sh unless --dry-run is passed. Reclassified from MEDIUM read-only to HIGH mutating-unless-dry-run after source audit."
      ;;
    scripts/run-migrations.sh)
      echo "DATABASE_MIGRATION_EXECUTION|HIGH|MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED|YES_HUMAN_AND_CSIIME|STAGING_AND_PROD_APPROVED|curriculum-migration-worker|SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY|REQUIRED_EXISTING_GUARDED|COMPLIANT_WITH_SAFEGUARDS|NONE|Enforces explicit MIGRATION_DATABASE_URL != DATABASE_URL and rejects Supavisor port 6543 / transaction pooler; --dry-run allowed for validation; production apply requires CS-IIME + human approval and backup checkpoint.|Central migration runner invoking server/db/migrateCli.ts with non-pooled migration credentials."
      ;;
    scripts/textbook-db/textbook-db-provision.sh)
      echo "TEXTBOOK_DATABASE_PROVISIONING|HIGH|MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED|YES_HUMAN_AND_CSIIME|STAGING_AND_PROD_APPROVED|curriculum-migration-worker|SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY|REQUIRED_EXISTING_GUARDED|REMEDIATION_REQUIRED|NONE|CFIPRE readiness required; REMEDIATION REQUIRED: remove runtime DATABASE_URL / PGHOST fallback in wrapper and server/textbooks/governanceCli.ts so only MIGRATION_DATABASE_URL is accepted for mutating DB provisioning.|Wraps server/textbooks/governanceCli.ts provision. Currently falls back to DATABASE_URL when MIGRATION_DATABASE_URL is unset."
      ;;
    scripts/textbook-db/textbook-db-migrate.sh)
      echo "TEXTBOOK_DATABASE_MIGRATION|HIGH|MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED|YES_HUMAN_AND_CSIIME|STAGING_AND_PROD_APPROVED|curriculum-migration-worker|SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY|REQUIRED_EXISTING_GUARDED|REMEDIATION_REQUIRED|NONE|REMEDIATION REQUIRED: enforce MIGRATION_DATABASE_URL != DATABASE_URL (remove runtime DATABASE_URL / PGHOST fallback in wrapper and governanceCli.ts); require CS-IIME + human approval before production apply.|Wraps server/textbooks/governanceCli.ts migrate."
      ;;
    scripts/textbook-db/textbook-db-verify.sh)
      echo "READ_ONLY_VERIFICATION|LOW|CLOUD_BUILD_READ_ONLY_AUDIT|NO|CI_STAGING_PROD|cloudbuild-verification-sa|SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY|READ_ONLY|REMEDIATION_RECOMMENDED|NONE|Verified strictly read-only SELECT queries in governanceCli.ts runVerify(); REMEDIATION RECOMMENDED: bind to dedicated read-only verification role rather than migration or broad runtime credentials.|Verifies central_textbooks tables, triggers, and textbook_generation_policies."
      ;;
    scripts/textbook-db/textbook-policy-seed.sh)
      echo "DATABASE_POLICY_SEEDING|HIGH|MANUAL_CLOUD_BUILD_APPROVAL_REQUIRED|YES_HUMAN_AND_CSIIME|STAGING_AND_PROD_APPROVED|curriculum-migration-worker|SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY|REQUIRED_EXISTING_GUARDED|REMEDIATION_REQUIRED|NONE|Idempotent policy upsert, but mutates central_textbooks.textbook_generation_policies; REMEDIATION REQUIRED: enforce MIGRATION_DATABASE_URL != DATABASE_URL instead of falling back to runtime DATABASE_URL.|Wraps server/textbooks/governanceCli.ts seed."
      ;;
    scripts/textbook-db/textbook-system-install.sh)
      echo "COMPOSITE_TEXTBOOK_INSTALLATION|CRITICAL|PROHIBITED_BATCH_MANUAL_APPROVAL_ONLY|YES_HUMAN_AND_CSIIME|MANUAL_REVIEW_ONLY|curriculum-migration-worker|SUPABASE_DEFAULT_CLOUDSQL_DEDICATED_ONLY|REQUIRED_EXISTING_GUARDED|REMEDIATION_REQUIRED|NONE|PROHIBITED from scheduled or automated batch execution. Chains provision -> migrate -> seed -> verify without inter-stage approval gates; execute individual single-script stages via CS-IIME + Cloud Build instead.|Composite textbook wrapper spanning multiple mutating stages."
      ;;
    scripts/verify-cloud-run-jobs.sh)
      echo "READ_ONLY_VERIFICATION|LOW|CLOUD_BUILD_READ_ONLY_AUDIT|NO|CI_STAGING_PROD|cloudbuild-verification-sa|NONE|READ_ONLY|COMPLIANT|NONE|Confirmed strictly read-only gcloud run jobs describe checks; no state mutation.|Verifies Cloud Run Jobs definitions in target GCP project/region."
      ;;
    scripts/verify-csiime-governed-readiness.sh)
      echo "READ_ONLY_VERIFICATION|LOW|CLOUD_BUILD_READ_ONLY_AUDIT|NO|CI_STAGING_PROD|cloudbuild-verification-sa|NONE|READ_ONLY|COMPLIANT|NONE|Confirmed strictly read-only CS-IIME readiness inspector (--mode=production or local-dev, --json); zero resource or DB mutations.|Read-only CS-IIME governed readiness gate."
      ;;
    scripts/verify-gcp-domain-separation.sh)
      echo "READ_ONLY_VERIFICATION|LOW|CLOUD_BUILD_READ_ONLY_AUDIT|NO|CI_STAGING_PROD|cloudbuild-verification-sa|NONE|READ_ONLY|COMPLIANT|NONE|Confirmed strictly read-only Cloud Run/domain-mapping/Cloud Build trigger inspection and HTTPS GET probes.|Verifies domain & Cloud Run service separation."
      ;;
    .scme-validation/step-1.sh)
      echo "CI_SCME_VALIDATION|MEDIUM|CI_EPHEMERAL_VALIDATION_ONLY|YES_FOR_NON_CI_BLOCKED|MANUAL_REVIEW_ONLY|scme-build-validator|EPHEMERAL_CI_POSTGRES17_ONLY|EPHEMERAL_CI_ONLY|COMPLIANT_WITH_SAFEGUARDS|NONE|Fail-closed ephemeral CI PostgreSQL 17 test container setup; requires SCME_VALIDATION_EPHEMERAL_CI=1, blocks NODE_ENV=production/SCME_ENVIRONMENT=PRODUCTION/K_SERVICE, enforces NOBYPASSRLS CI role, umask 077, mktemp + EXIT cleanup trap, and zero production mutation commands.|Isolated CI validation step 1 for ephemeral SCME PostgreSQL 17 testing; strictly blocked from staging and production execution."
      ;;
    .scme-validation/step-1.checked.sh)
      echo "READ_ONLY_VERIFICATION|LOW|CLOUD_BUILD_READ_ONLY_AUDIT|NO|CI_STAGING_PROD|cloudbuild-verification-sa|NONE|READ_ONLY|COMPLIANT|NONE|Confirmed strictly read-only validator for .scme-validation/step-1.sh (syntax, strict mode, fail-closed CI guard, NOBYPASSRLS role, zero Cloud Build double-dollar syntax, zero production mutation commands); executes zero Docker or DB mutations.|Read-only static verification gate for SCME validation step 1."
      ;;
    .scme-validation/step-2.sh)
      echo "CI_SCME_VALIDATION|MEDIUM|CI_EPHEMERAL_VALIDATION_ONLY|YES_FOR_NON_CI_BLOCKED|MANUAL_REVIEW_ONLY|scme-build-validator|NONE|READ_ONLY|COMPLIANT_WITH_SAFEGUARDS|NONE|Fail-closed non-deploying SCME static/unit/build/manifest validation script; blocks NODE_ENV=production/SCME_ENVIRONMENT=PRODUCTION/K_SERVICE, verifies dedicated Cloud SQL PG17 SCME manifest invariants, and contains zero Docker push or Cloud Run deploy commands.|Isolated CI validation step 2 for SCME static, security, build, and manifest checks; strictly blocked from production execution."
      ;;
    .scme-validation/step-2.checked.sh)
      echo "READ_ONLY_VERIFICATION|LOW|CLOUD_BUILD_READ_ONLY_AUDIT|NO|CI_STAGING_PROD|cloudbuild-verification-sa|NONE|READ_ONLY|COMPLIANT|NONE|Confirmed strictly read-only validator for .scme-validation/step-2.sh and deploy/cloud-run/curriculum-scme-service.yaml (syntax, strict mode, authoritative Cloud SQL PG17 manifest invariants, zero production mutation commands); executes zero installs or builds.|Read-only static verification gate for SCME validation step 2."
      ;;
    .scme-validation/step-3.sh)
      echo "CI_SCME_VALIDATION|MEDIUM|CI_EPHEMERAL_VALIDATION_ONLY|YES_FOR_NON_CI_BLOCKED|MANUAL_REVIEW_ONLY|scme-build-validator|EPHEMERAL_CI_POSTGRES17_ONLY|EPHEMERAL_CI_ONLY|COMPLIANT_WITH_SAFEGUARDS|NONE|Fail-closed ephemeral CI PG17 migration and SCME test runner; requires SCME_VALIDATION_EPHEMERAL_CI=1, blocks NODE_ENV=production/SCME_ENVIRONMENT=PRODUCTION/K_SERVICE, enforces RFC1918/loopback-only IPv4 host validation, distinct MIGRATION_DATABASE_URL != DATABASE_URL, set +x secret safety, and zero production mutation commands.|Isolated CI validation step 3 for ephemeral SCME PG17 migrations and tests; strictly blocked from staging and production execution."
      ;;
    .scme-validation/step-3.checked.sh)
      echo "READ_ONLY_VERIFICATION|LOW|CLOUD_BUILD_READ_ONLY_AUDIT|NO|CI_STAGING_PROD|cloudbuild-verification-sa|NONE|READ_ONLY|COMPLIANT|NONE|Confirmed strictly read-only validator for .scme-validation/step-3.sh (syntax, strict mode, fail-closed CI guard, private/loopback IPv4 DB restriction, distinct migration/runtime credentials, zero secret printing, zero production mutation commands); never connects to any database.|Read-only static verification gate for SCME validation step 3."
      ;;
    *)
      echo "UNCLASSIFIED|CRITICAL|BLOCKED_UNCLASSIFIED|YES_REVIEW_REQUIRED|NONE|NONE|UNKNOWN|UNKNOWN|BLOCKED_UNCLASSIFIED|UNCLASSIFIED_SCRIPT|BLOCKED — UNCLASSIFIED. Script is absent from explicit governance policy and cannot be executed until reviewed, classified, hash-pinned, and approved.|New, renamed, or unknown shell script detected."
      ;;
  esac
}

discover_scripts() {
  (
    cd "${REPO_ROOT_ABS}"
    find . \
      -path './.git' -prune -o \
      -path './node_modules' -prune -o \
      -path './dist' -prune -o \
      -path './build' -prune -o \
      -path './coverage' -prune -o \
      -path './artifacts' -prune -o \
      -path './.aistudio' -prune -o \
      -type f -name '*.sh' -print
  ) | sed 's|^\./||' | LC_ALL=C sort
}

# Parse baseline TSV or JSON into associative map: BASELINE_HASHES[path]=sha256
declare -A BASELINE_HASHES=()
declare -A BASELINE_SEEN=()
BASELINE_LOADED=0

load_baseline() {
  local file_path="$1"
  if [[ -z "$file_path" ]]; then
    return 0
  fi
  if [[ ! -f "$file_path" ]]; then
    echo "Error: baseline file not found: '${file_path}'" >&2
    exit 1
  fi

  if [[ "$file_path" == *.json ]]; then
    if ! command -v node >/dev/null 2>&1; then
      echo "Error: node is required to parse JSON baseline '${file_path}'." >&2
      exit 1
    fi
    local parsed
    parsed="$(node -e '
      const fs = require("node:fs");
      const raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const entries = Array.isArray(raw) ? raw : (Array.isArray(raw.scripts) ? raw.scripts : null);
      if (!entries) { process.exit(2); }
      for (const item of entries) {
        if (!item || typeof item.path !== "string" || typeof item.sha256 !== "string") {
          process.exit(3);
        }
        process.stdout.write(`${item.path}\t${item.sha256}\n`);
      }
    ' "$file_path")" || {
      echo "Error: invalid JSON baseline format in '${file_path}'." >&2
      exit 1
    }
    while IFS=$'\t' read -r b_path b_sha; do
      [[ -z "$b_path" ]] && continue
      BASELINE_HASHES["$b_path"]="$b_sha"
    done <<< "$parsed"
  else
    # TSV with header: path <tab> sha256 ...
    local line_no=0
    while IFS=$'\t' read -r col1 col2 _rest; do
      line_no=$((line_no + 1))
      if ((line_no == 1)) && [[ "$col1" == "path" ]]; then
        continue
      fi
      [[ -z "$col1" ]] && continue
      BASELINE_HASHES["$col1"]="$col2"
    done < "$file_path"
  fi
  BASELINE_LOADED=1
}

if [[ "$COMMAND" == "list" ]]; then
  discover_scripts
  exit 0
fi

if [[ "$COMMAND" == "hash" ]]; then
  rel="${TARGET_SCRIPT#./}"
  abs="${REPO_ROOT_ABS}/${rel}"
  if [[ ! -f "$abs" ]]; then
    echo "Error: script file not found: '${rel}'" >&2
    exit 1
  fi
  sha256_file "$abs"
  exit 0
fi

if [[ "$COMMAND" == "classify" ]]; then
  rel="${TARGET_SCRIPT#./}"
  abs="${REPO_ROOT_ABS}/${rel}"
  file_sha="FILE_NOT_FOUND"
  if [[ -f "$abs" ]]; then
    file_sha="$(sha256_file "$abs")"
  fi
  IFS='|' read -r category risk auto_exec approval allowed_env exec_id db_rule adopt_rule remediation conflict controls notes <<< "$(policy_for "$rel")"
  cat <<EOF
script:                 $rel
sha256:                 $file_sha
category:               $category
risk:                   $risk
auto_exec_policy:       $auto_exec
approval_required:      $approval
allowed_env:            $allowed_env
execution_identity:     $exec_id
database_provider_rule: $db_rule
adopt_before_create:    $adopt_rule
remediation_status:     $remediation
conflict_status:        $conflict
controls:               $controls
notes:                  $notes
execution_allow_list:   NO (assessment metadata only; CS-IIME enforces execution eligibility)
EOF
  if [[ "$category" == "UNCLASSIFIED" ]]; then
    exit 2
  fi
  exit 0
fi

load_baseline "${BASELINE_FILE}"

mapfile -t SCRIPTS < <(discover_scripts)

total=0
classified=0
unclassified=0
manual_review=0
read_only=0
drifted=0
missing_from_repo=0
remediation_needed=0
conflict_count=0

if [[ "$COMMAND" == "audit" ]]; then
  mkdir -p "${OUT_DIR}"
  MD_REPORT="${OUT_DIR}/shell-script-inventory.md"
  TSV_REGISTRY="${OUT_DIR}/shell-script-control-registry.tsv"
  JSON_REGISTRY="${OUT_DIR}/shell-script-control-registry.json"
  SUMMARY_TXT="${OUT_DIR}/shell-script-control-summary.txt"

  {
    echo "# Shell Script Governance Inventory & Control Report"
    echo
    echo "- Governance Manager Version: \`${SCRIPT_VERSION}\`"
    echo "- Repository Root: \`${REPO_ROOT_ABS}\`"
    echo "- Generated UTC: \`$(date -u +"%Y-%m-%dT%H:%M:%SZ")\`"
    echo "- Baseline Manifest: \`${BASELINE_FILE:-NONE}\`"
    echo "- Execution Authority Notice: **This inventory is assessment metadata only — NEVER an unrestricted execution allow-list. CS-IIME enforces execution eligibility, CFIPRE enforces provisioning readiness, and Cloud Build is the exclusive controlled execution plane.**"
    echo
    echo "| Script | SHA-256 (prefix) | Category | Risk | Execution Policy | Approval | Execution Identity | DB Provider Rule | Drift | Remediation | Conflict |"
    echo "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
  } > "${MD_REPORT}"

  printf 'path\tsha256\tcategory\trisk\tauto_exec_policy\tapproval_required\tallowed_env\texecution_identity\tdatabase_provider_rule\tadopt_before_create\tdrift_status\tremediation_status\tconflict_status\texecution_approval_status\tcontrols\tnotes\n' > "${TSV_REGISTRY}"
fi

JSON_ENTRIES=""
MISSING_ENTRIES_JSON=""
DRIFT_DETAILS=()

for rel in "${SCRIPTS[@]}"; do
  [[ -z "$rel" ]] && continue
  total=$((total + 1))

  abs="${REPO_ROOT_ABS}/${rel}"
  file_sha="$(sha256_file "$abs")"

  IFS='|' read -r category risk auto_exec approval allowed_env exec_id db_rule adopt_rule remediation conflict controls notes <<< "$(policy_for "$rel")"

  drift_status="NO_BASELINE"
  baseline_sha=""
  if ((BASELINE_LOADED == 1)); then
    if [[ -v "BASELINE_HASHES[$rel]" ]]; then
      BASELINE_SEEN["$rel"]=1
      baseline_sha="${BASELINE_HASHES[$rel]}"
      if [[ "$baseline_sha" == "$file_sha" ]]; then
        drift_status="MATCHES_BASELINE"
      else
        drift_status="MODIFIED_RE_REVIEW_REQUIRED"
        drifted=$((drifted + 1))
        DRIFT_DETAILS+=("MODIFIED: ${rel} (baseline=${baseline_sha:0:12}, current=${file_sha:0:12})")
      fi
    else
      drift_status="NEW_NOT_IN_BASELINE"
      drifted=$((drifted + 1))
      DRIFT_DETAILS+=("NEW_SCRIPT: ${rel} (sha256=${file_sha:0:12})")
    fi
  fi

  if [[ "$category" == "UNCLASSIFIED" ]]; then
    unclassified=$((unclassified + 1))
  else
    classified=$((classified + 1))
  fi

  if [[ "$auto_exec" == "CLOUD_BUILD_READ_ONLY_AUDIT" ]]; then
    read_only=$((read_only + 1))
  else
    manual_review=$((manual_review + 1))
  fi

  if [[ "$remediation" == "REMEDIATION_REQUIRED" || "$remediation" == "BLOCKED_UNCLASSIFIED" ]]; then
    remediation_needed=$((remediation_needed + 1))
  fi

  if [[ "$conflict" != "NONE" ]]; then
    conflict_count=$((conflict_count + 1))
  fi

  if [[ "$COMMAND" == "audit" ]]; then
    printf '| `%s` | `%s` | `%s` | **%s** | `%s` | `%s` | `%s` | `%s` | `%s` | `%s` | `%s` |\n' \
      "$rel" "${file_sha:0:12}" "$category" "$risk" "$auto_exec" "$approval" "$exec_id" "$db_rule" "$drift_status" "$remediation" "$conflict" >> "${MD_REPORT}"

    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\tASSESSMENT_ONLY_NOT_EXECUTION_ALLOWLIST\t%s\t%s\n' \
      "$rel" "$file_sha" "$category" "$risk" "$auto_exec" "$approval" "$allowed_env" "$exec_id" "$db_rule" "$adopt_rule" "$drift_status" "$remediation" "$conflict" "$controls" "$notes" >> "${TSV_REGISTRY}"

    entry_json=$(cat <<EOF
    {
      "path": "$(json_escape "$rel")",
      "sha256": "$(json_escape "$file_sha")",
      "baselineSha256": $(if [[ -n "$baseline_sha" ]]; then printf '"%s"' "$(json_escape "$baseline_sha")"; else printf 'null'; fi),
      "category": "$(json_escape "$category")",
      "risk": "$(json_escape "$risk")",
      "autoExecPolicy": "$(json_escape "$auto_exec")",
      "approvalRequired": "$(json_escape "$approval")",
      "allowedEnv": "$(json_escape "$allowed_env")",
      "executionIdentity": "$(json_escape "$exec_id")",
      "databaseProviderRule": "$(json_escape "$db_rule")",
      "adoptBeforeCreate": "$(json_escape "$adopt_rule")",
      "driftStatus": "$(json_escape "$drift_status")",
      "remediationStatus": "$(json_escape "$remediation")",
      "conflictStatus": "$(json_escape "$conflict")",
      "executionApprovalStatus": "ASSESSMENT_ONLY_NOT_EXECUTION_ALLOWLIST",
      "controls": "$(json_escape "$controls")",
      "notes": "$(json_escape "$notes")"
    }
EOF
)
    if [[ -n "$JSON_ENTRIES" ]]; then
      JSON_ENTRIES="${JSON_ENTRIES},"$'\n'"${entry_json}"
    else
      JSON_ENTRIES="${entry_json}"
    fi
  fi
done

# Detect deleted or renamed scripts that were present in the reviewed baseline
if ((BASELINE_LOADED == 1)); then
  while IFS= read -r b_path; do
    [[ -z "$b_path" ]] && continue
    if [[ ! -v "BASELINE_SEEN[$b_path]" ]]; then
      missing_from_repo=$((missing_from_repo + 1))
      drifted=$((drifted + 1))
      DRIFT_DETAILS+=("MISSING_OR_RENAMED: ${b_path} (baseline=${BASELINE_HASHES[$b_path]:0:12})")
      m_json="    {\"path\": \"$(json_escape "$b_path")\", \"baselineSha256\": \"$(json_escape "${BASELINE_HASHES[$b_path]}")\", \"driftStatus\": \"MISSING_OR_RENAMED\"}"
      if [[ -n "$MISSING_ENTRIES_JSON" ]]; then
        MISSING_ENTRIES_JSON="${MISSING_ENTRIES_JSON},"$'\n'"${m_json}"
      else
        MISSING_ENTRIES_JSON="${m_json}"
      fi
    fi
  done < <(printf '%s\n' "${!BASELINE_HASHES[@]}" | LC_ALL=C sort)
fi

if [[ "$COMMAND" == "audit" ]]; then
  cat > "${JSON_REGISTRY}" <<EOF
{
  "schemaVersion": "2.0.0",
  "governanceToolVersion": "${SCRIPT_VERSION}",
  "generatedAtUtc": "$(date -u +"%Y-%m-%dT%H:%M:%SZ")",
  "isExecutionAllowList": false,
  "executionAuthority": "CS-IIME",
  "readinessAuthority": "CFIPRE",
  "executionControlPlane": "GOOGLE_CLOUD_BUILD",
  "baselineManifest": $(if [[ -n "$BASELINE_FILE" ]]; then printf '"%s"' "$(json_escape "$BASELINE_FILE")"; else printf 'null'; fi),
  "summary": {
    "totalScripts": ${total},
    "classifiedScripts": ${classified},
    "unclassifiedBlocked": ${unclassified},
    "readOnlyAuditEligible": ${read_only},
    "manualOrApprovalGated": ${manual_review},
    "driftedOrChanged": ${drifted},
    "missingFromRepo": ${missing_from_repo},
    "remediationRequired": ${remediation_needed},
    "unresolvedConflicts": ${conflict_count}
  },
  "scripts": [
${JSON_ENTRIES}
  ],
  "missingBaselineScripts": [
${MISSING_ENTRIES_JSON}
  ]
}
EOF

  {
    echo "Shell Script Governance Summary"
    echo "==============================="
    echo "Governance tool version:      ${SCRIPT_VERSION}"
    echo "Total *.sh scripts found:     ${total}"
    echo "Classified scripts:           ${classified}"
    echo "Unclassified (BLOCKED):       ${unclassified}"
    echo "Read-only audit-eligible:     ${read_only}"
    echo "Approval / manual gated:      ${manual_review}"
    echo "Baseline drift detected:      ${drifted}"
    echo "Missing/renamed vs baseline:  ${missing_from_repo}"
    echo "Remediation required:         ${remediation_needed}"
    echo "Unresolved conflicts:         ${conflict_count}"
    echo "Execution allow-list:         NO (CS-IIME enforces execution eligibility)"
    echo
    if ((${#DRIFT_DETAILS[@]} > 0)); then
      echo "Drift Details:"
      for d in "${DRIFT_DETAILS[@]}"; do
        echo "  - ${d}"
      done
      echo
    fi
    echo "Reports written:"
    echo "  - ${MD_REPORT}"
    echo "  - ${TSV_REGISTRY}"
    echo "  - ${JSON_REGISTRY}"
    echo "  - ${SUMMARY_TXT}"
  } > "${SUMMARY_TXT}"

  cat "${SUMMARY_TXT}"
else
  echo "Shell Script Governance Check"
  echo "  Total:        ${total}"
  echo "  Classified:   ${classified}"
  echo "  Unclassified: ${unclassified}"
  echo "  Read-only:    ${read_only}"
  echo "  Gated:        ${manual_review}"
  echo "  Drifted:      ${drifted}"
  echo "  Conflicts:    ${conflict_count}"
  if ((${#DRIFT_DETAILS[@]} > 0)); then
    echo "  Drift details:"
    for d in "${DRIFT_DETAILS[@]}"; do
      echo "    - ${d}"
    done
  fi
fi

if ((unclassified > 0)); then
  echo "GOVERNANCE GATE FAILED: ${unclassified} unclassified shell script(s) detected." >&2
  exit 2
fi

if ((drifted > 0)); then
  echo "GOVERNANCE GATE FAILED: ${drifted} script drift/change event(s) detected against reviewed baseline." >&2
  exit 2
fi

if ((STRICT_MANUAL_REVIEW == 1 && manual_review > 0)); then
  echo "STRICT REVIEW GATE: ${manual_review} script(s) require manual review or approval before execution." >&2
  exit 3
fi

exit 0
