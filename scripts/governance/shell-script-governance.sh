#!/usr/bin/env bash
#
# Curriculum Server — Shell Script Classification & Implementation Control
# Version: 1.0.0
#
# This is a GOVERNANCE / POLICY-ASSESSMENT utility. It inventories and classifies
# repository .sh files, emits a per-script implementation-control registry, and
# checks whether each file is eligible for a future governed integration.
#
# It DOES NOT execute, source, chmod, install, modify, approve, or deploy any
# discovered script. It does not grant execution permission.
#
# Usage:
#   bash scripts/governance/shell-script-governance.sh audit
#   bash scripts/governance/shell-script-governance.sh check
#   bash scripts/governance/shell-script-governance.sh --help
#
# Optional:
#   --repo-root PATH
#   --report-dir PATH
#
# Exit codes:
#   0 = audit completed; no unclassified scripts or policy errors
#   1 = operational error / invalid invocation
#   2 = audit completed; review, policy, or unclassified items remain
#
# IMPORTANT:
#   "AUTO-CHECK" means eligible for read-only checks after Cloud Build integration.
#   It does NOT mean the script is approved for production execution.
#   Mutating operations require their own approved workflow and approval evidence.

set -Eeuo pipefail
IFS=$'\n\t'

VERSION="1.0.0"
MODE="audit"
REPO_ROOT="."
REPORT_DIR=""

usage() {
  cat <<'USAGE'
Curriculum Server Shell Script Classification & Implementation Control

Commands:
  audit       Inventory all .sh files and generate control reports (default)
  check       Audit and return non-zero if any review/policy item remains
  --help      Show this help

Options:
  --repo-root PATH   Repository root (default: current directory)
  --report-dir PATH  Report directory (default: <repo-root>/artifacts/shell-script-governance)

Generated files:
  shell-script-inventory.md
  shell-script-control-registry.tsv
  shell-script-control-summary.txt

Safety:
  This utility never executes or sources discovered shell scripts.
  It never approves a script or changes infrastructure.
USAGE
}

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

while (($#)); do
  case "$1" in
    scripts/governance/shell-script-governance.sh)
      printf '%s\n' 'GOVERNANCE INVENTORY & POLICY ASSESSMENT|MEDIUM|PULL REQUEST / SCHEDULED AUDIT|REPOSITORY REVIEW FOR POLICY CHANGES; NO EXECUTION AUTHORITY|CLOUD BUILD + CS-IIME GOVERNANCE OWNER|READ-ONLY REPOSITORY SCAN; DO NOT EXECUTE DISCOVERED SCRIPTS; REVIEW GENERATED REGISTRY; NO SELF-APPROVAL|Inventories and classifies shell scripts; its output is not an execution allow-list.' ;;
    audit|check)
      MODE="$1"; shift ;;
    --repo-root)
      (($# >= 2)) || fail "--repo-root requires a path"
      REPO_ROOT="$2"; shift 2 ;;
    --report-dir)
      (($# >= 2)) || fail "--report-dir requires a path"
      REPORT_DIR="$2"; shift 2 ;;
    --help|-h)
      usage; exit 0 ;;
    *)
      fail "Unknown argument: $1" ;;
  esac
done

command -v find >/dev/null 2>&1 || fail "find is required"
command -v sort >/dev/null 2>&1 || fail "sort is required"
command -v grep >/dev/null 2>&1 || fail "grep is required"
command -v awk >/dev/null 2>&1 || fail "awk is required"

REPO_ROOT="$(cd "$REPO_ROOT" 2>/dev/null && pwd -P)" ||
  fail "Repository root is inaccessible"

[[ -n "$REPORT_DIR" ]] || REPORT_DIR="$REPO_ROOT/artifacts/shell-script-governance"
mkdir -p "$REPORT_DIR" || fail "Cannot create report directory"

# The policy table is intentionally explicit. Unknown or renamed scripts do not
# inherit permissions: they become UNCLASSIFIED / BLOCKED until reviewed.
# Fields: class | risk | trigger | approval | owner | control | rationale
policy_for() {
  case "$1" in
    scripts/governance/shell-script-governance.sh)
      printf '%s\n' 'GOVERNANCE INVENTORY & POLICY ASSESSMENT|MEDIUM|PULL REQUEST / SCHEDULED AUDIT|REPOSITORY REVIEW FOR POLICY CHANGES; NO EXECUTION AUTHORITY|CLOUD BUILD + CS-IIME GOVERNANCE OWNER|READ-ONLY REPOSITORY SCAN; DO NOT EXECUTE DISCOVERED SCRIPTS; REVIEW GENERATED REGISTRY; NO SELF-APPROVAL|Inventories and classifies shell scripts; its output is not an execution allow-list.' ;;
    deploy/provision-curriculum-gcp-foundation.sh)
      printf '%s\n' 'INFRASTRUCTURE & IAM PROVISIONING|CRITICAL|MANUAL REQUEST VIA APPROVED CLOUD BUILD|HUMAN APPROVAL REQUIRED FOR EVERY MUTATING APPLY|CS-IIME + CLOUD BUILD|ADOPT EXISTING RESOURCES; PLAN/DRY-RUN FIRST; LEAST-PRIVILEGE IDENTITY; NO SECRET-VERSION CREATION; EXPLICIT CHANGE EVIDENCE|Foundation script can affect APIs, identities, IAM, Artifact Registry, messaging and Secret Manager access.' ;;
    deploy/provision-postgresql-databases.sh)
      printf '%s\n' 'DATABASE PROVISIONING & MIGRATION|CRITICAL|APPROVED DATABASE PROVISIONING WORKFLOW|HUMAN APPROVAL FOR PRODUCTION MIGRATION OR RESOURCE CREATION|PROVISIONING ORCHESTRATOR + CS-IIME|REQUIRE EXPLICIT MIGRATION CREDENTIALS; VERIFY PROVIDER; BACKUP/RECOVERY PLAN; MIGRATION LEDGER; NO RUNTIME URL FALLBACK|Must honour Supabase as shared default and Cloud SQL only for approved dedicated deployments.' ;;
    deploy/deploy-central-curriculum-textbook-databases.sh)
      printf '%s\n' 'TEXTBOOK DATABASE PROVISIONING & MIGRATION|CRITICAL|APPROVED TEXTBOOK DATABASE WORKFLOW|HUMAN APPROVAL FOR PRODUCTION MIGRATION/SEED|PROVISIONING ORCHESTRATOR + CS-IIME|CHECK PROVIDER AND EXISTING SCHEMA; MIGRATION LEDGER; BACKUP; EXPLICIT MIGRATION CREDENTIALS; RESOLVE OVERLAP WITH POSTGRESQL PROVISIONER|Potential responsibility overlap with deploy/provision-postgresql-databases.sh must be resolved before automation.' ;;
    deploy/deploy-billing-payments.sh)
      printf '%s\n' 'PRODUCTION SERVICE DEPLOYMENT|HIGH|APPROVED RELEASE / CLOUD BUILD PIPELINE|RELEASE APPROVAL REQUIRED|CLOUD BUILD + SERVICE OWNER|VERIFY TARGET, IMAGE, RUNTIME IDENTITY, SECRET REFERENCES, INGRESS AND BACKEND INVOCATION; KEEP PAYMENT FEATURES DISABLED UNTIL CONFIGURED|Deployment and payment integration can affect production service exposure and financial workflows.' ;;
    scripts/provision-central-storage.sh)
      printf '%s\n' 'STORAGE PROVISIONING|HIGH|AUTHORISED TENANT PROVISIONING EVENT|HUMAN APPROVAL UNTIL DRY-RUN/ADOPTION CONTROLS VERIFIED|PROVISIONING ORCHESTRATOR + CS-IIME|ADD/VERIFY DRY-RUN; ADOPT EXISTING BUCKET; PUBLIC ACCESS PREVENTION; UNIFORM ACCESS; RETENTION REVIEW; NO DELETION|Storage creation/configuration may mutate tenant resources; current script needs explicit safety review.' ;;
    scripts/provision-cf-hr.sh)
      printf '%s\n' 'FEATURE DATABASE MIGRATION & ACCEPTANCE|HIGH|AUTHORISED CF-HR FEATURE PROVISIONING EVENT|APPROVAL PER PRODUCTION MIGRATION POLICY|PROVISIONING ORCHESTRATOR + CS-IIME|CHECK TENANT/FEATURE READINESS; MIGRATION ROLE ONLY; VERIFY FORCE RLS; RUN ACCEPTANCE TESTS; RECORD EVIDENCE|Feature-specific migrations and security checks; not a general-purpose deployment script.' ;;
    scripts/provision-sirat-auth.sh)
      printf '%s\n' 'FEATURE AUTHENTICATION TEMPLATE MIGRATION|HIGH|AUTHORISED SIRAT PROVISIONING EVENT|APPROVAL PER PRODUCTION MIGRATION POLICY|PROVISIONING ORCHESTRATOR + CS-IIME|CHECK TENANT/FEATURE READINESS; MIGRATION ROLE ONLY; VERIFY SIX SIRAT RLS TABLES; RUN SECURITY TESTS; RECORD EVIDENCE|Applies/verifies the reusable SIRAT school-instance authentication template; not complete identity infrastructure provisioning.' ;;
    scripts/provision-tenant-db.sh)
      printf '%s\n' 'TENANT DATABASE READINESS / SECURITY CHECK|MEDIUM|TENANT PROVISIONING READINESS GATE|READ-ONLY AUTOMATION; ANY MUTATION REQUIRES SEPARATE APPROVAL|CFIPRE + PROVISIONING ORCHESTRATOR|VERIFY TENANT ISOLATION AND RLS; MUST NOT CREATE A PHYSICAL DATABASE PER SCHOOL; FAIL CLOSED ON MISSING TENANT CONTEXT|Shared PostgreSQL tenant readiness/security check.' ;;
    scripts/run-migrations.sh)
      printf '%s\n' 'DATABASE MIGRATION DISPATCHER|CRITICAL|APPROVED MIGRATION WORKFLOW ONLY|HUMAN APPROVAL FOR PRODUCTION MIGRATIONS|CS-IIME + CLOUD BUILD|MIGRATION_DATABASE_URL ONLY; REJECT RUNTIME DATABASE_URL; VERIFY TARGET/LEDGER; BACKUP/RECOVERY; NO UNREVIEWED MIGRATION BATCH|Common migration runner with elevated schema-changing capability.' ;;
    scripts/textbook-db/textbook-db-provision.sh)
      printf '%s\n' 'TEXTBOOK DATABASE PROVISIONING|HIGH|APPROVED TEXTBOOK INSTALL WORKFLOW|HUMAN APPROVAL FOR PRODUCTION PROVISIONING|CS-IIME + PROVISIONING ORCHESTRATOR|EXPLICIT MIGRATION CREDENTIALS; PROVIDER CHECK; ADOPT EXISTING SCHEMA; NO RECREATE/RESET; RECORD RESULTS|Invokes textbook governance CLI provisioning.' ;;
    scripts/textbook-db/textbook-db-migrate.sh)
      printf '%s\n' 'TEXTBOOK DATABASE MIGRATION|CRITICAL|APPROVED TEXTBOOK MIGRATION WORKFLOW|HUMAN APPROVAL FOR PRODUCTION MIGRATIONS|CS-IIME + CLOUD BUILD|MIGRATION ROLE ONLY; MIGRATION LEDGER; BACKUP/RECOVERY; PROVIDER CHECK; NO RUNTIME CREDENTIAL FALLBACK|Applies versioned textbook database migrations.' ;;
    scripts/textbook-db/textbook-db-verify.sh)
      printf '%s\n' 'TEXTBOOK DATABASE VERIFICATION|MEDIUM|POST-MIGRATION / SCHEDULED READ-ONLY CHECK|AUTO-CHECK AFTER READ-ONLY BEHAVIOUR IS VERIFIED|CLOUD BUILD + CS-IIME|READ-ONLY DATABASE IDENTITY; VERIFY RLS, TRIGGERS, POLICIES AND NERDC STRUCTURE; NO REPAIR SIDE EFFECTS|Verification only; confirm the CLI verify command is genuinely read-only.' ;;
    scripts/textbook-db/textbook-policy-seed.sh)
      printf '%s\n' 'TEXTBOOK POLICY DATA SEED|HIGH|APPROVED TEXTBOOK POLICY INITIALISATION|HUMAN APPROVAL FOR PRODUCTION SEED|CS-IIME + TEXTBOOK WORKFLOW OWNER|IDEMPOTENCY CHECK; PRESERVE SUPER ADMIN CUSTOMISATIONS; PREVIEW INSERTS; TRANSACTION/RECOVERY; RECORD ROW COUNTS|Data seeding is a write operation even when described as idempotent.' ;;
    scripts/textbook-db/textbook-system-install.sh)
      printf '%s\n' 'COMPOSITE TEXTBOOK INSTALLATION|CRITICAL|APPROVED TEXTBOOK INSTALL WORKFLOW ONLY|HUMAN APPROVAL; DO NOT SCHEDULE OR AUTO-RUN|CS-IIME + CLOUD BUILD|SEPARATE PROVISION/MIGRATE/SEED/VERIFY STEPS; DRY-RUN; STOP ON FAILURE; EXPLICIT APPROVAL BETWEEN MUTATING STAGES|Wrapper invokes several mutating operations and requires stronger orchestration controls.' ;;
    scripts/verify-cloud-run-jobs.sh)
      printf '%s\n' 'CLOUD RUN JOB VERIFICATION|LOW|PULL REQUEST / PRE-DEPLOY / SCHEDULED CHECK|AUTO-CHECK AFTER READ-ONLY VALIDATION|CLOUD BUILD|READ-ONLY IAM; PROJECT/REGION EXPLICIT; REPORT MISSING JOB/IDENTITY; NO CREATE/UPDATE|Describes and checks a Cloud Run Job and its configured identity.' ;;
    scripts/verify-csiime-governed-readiness.sh)
      printf '%s\n' 'CS-IIME GOVERNED READINESS GATE|MEDIUM|PRE-DEPLOY / GOVERNED READINESS WORKFLOW|AUTO-CHECK AFTER READ-ONLY VALIDATION|CS-IIME + CLOUD BUILD|READ-ONLY CREDENTIALS; DISTINGUISH FAIL FROM UNVERIFIED; EMIT EVIDENCE; NO REMEDIATION SIDE EFFECTS|Production readiness gate; confirm every adapter/check remains read-only.' ;;
    scripts/verify-gcp-domain-separation.sh)
      printf '%s\n' 'GCP SERVICE / DOMAIN VERIFICATION|LOW|PULL REQUEST / PRE-DEPLOY / SCHEDULED CHECK|AUTO-CHECK AFTER READ-ONLY VALIDATION|CLOUD BUILD|READ-ONLY IAM; VERIFY SERVICE, REVISION, IDENTITY, DOMAIN AND HTTPS; NO DOMAIN/ROUTE MUTATIONS|Intended to verify separation of Curriculum Server and Curriculum Flow.' ;;
    *)
      printf '%s\n' 'UNCLASSIFIED|UNKNOWN|BLOCKED — NO AUTOMATIC TRIGGER|HUMAN REVIEW AND REGISTRATION REQUIRED|GOVERNANCE OWNER|NO EXECUTION; REVIEW CONTENT, SIDE EFFECTS, IDENTITY, DEPENDENCIES AND APPROVALS BEFORE REGISTERING|New, renamed or unexpected script; no permissions are inherited.' ;;
  esac
}

timestamp="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
inventory="$REPORT_DIR/shell-script-inventory.md"
registry="$REPORT_DIR/shell-script-control-registry.tsv"
summary="$REPORT_DIR/shell-script-control-summary.txt"

mapfile -d '' files < <(
  find "$REPO_ROOT" \
    \( -type d \( -name .git -o -name node_modules -o -name .next -o -name dist \
       -o -name build -o -name coverage -o -name vendor -o -path "$REPORT_DIR" \) -prune \) \
    -o \( -type f -name '*.sh' -print0 \) |
  sort -z
)

# Registry columns are stable machine-readable policy metadata. This file is
# generated output, not an authorization token and not a source of secrets.
printf 'path\tgit_executable\tclassification\trisk\ttrigger\tapproval\towner\timplementation_control\trationale\tstatus\n' > "$registry"
cat > "$inventory" <<EOF
# Curriculum Server — Shell Script Inventory, Classification & Implementation Control

- Generated (UTC): \`$timestamp\`
- Governance tool version: \`$VERSION\`
- Repository: \`$REPO_ROOT\`
- Discovered shell scripts: \`${#files[@]}\`

> **Execution is not enabled by this report.** This is a classification and
> implementation-control registry. Every item remains NOT APPROVED until a
> separately reviewed approval record is created by the authorised governance
> process. This script never executes discovered scripts.

| Script | Class | Risk | Trigger / owner | Approval | Implementation control | Status |
|---|---|---|---|---|---|---|
EOF

total=0
unclassified=0
critical=0
high=0
medium=0
low=0
manual_review=0
policy_errors=0

for file in "${files[@]}"; do
  rel="${file#"$REPO_ROOT"/}"
  [[ "$rel" == "$file" ]] && rel="${file##*/}"

  IFS='|' read -r class risk trigger approval owner control rationale < <(policy_for "$rel")

  executable="no"
  [[ -x "$file" ]] && executable="yes"

  # Static indicators are flags for reviewer attention, not a substitute for
  # reading and testing the complete script.
  flags=()
  grep -Eiq 'rm[[:space:]]+-rf|terraform[[:space:]]+destroy|DROP[[:space:]]+(DATABASE|SCHEMA|TABLE)|TRUNCATE[[:space:]]' "$file" &&
    flags+=("destructive-command-pattern")
  grep -Eiq 'gcloud.*(delete|remove|set-iam-policy|add-iam-policy-binding)|terraform[[:space:]]+apply|kubectl.*(apply|delete)' "$file" &&
    flags+=("cloud-or-infrastructure-mutation-pattern")
  grep -Eiq 'DATABASE_URL' "$file" && flags+=("database-url-reference")
  grep -Eiq 'MIGRATION_DATABASE_URL' "$file" && flags+=("migration-url-reference")
  grep -Eiq 'SECRET|secretmanager' "$file" && flags+=("secret-reference")
  grep -Eiq -- '--dry-run|DRY_RUN|dry.run' "$file" && flags+=("dry-run-indicator")
  grep -Eiq -- '--apply|CONFIRM|confirmation' "$file" && flags+=("apply-or-confirmation-indicator")
  flag_text="none detected"
  if ((${#flags[@]})); then
    flag_text="$(IFS=,; printf '%s' "${flags[*]}")"
  fi

  status="NOT APPROVED — REVIEW REQUIRED"
  if [[ "$class" == "UNCLASSIFIED" ]]; then
    status="BLOCKED — UNCLASSIFIED"
    ((unclassified += 1))
    ((policy_errors += 1))
  else
    ((manual_review += 1))
  fi

  case "$risk" in
    CRITICAL) ((critical += 1)) ;;
    HIGH) ((high += 1)) ;;
    MEDIUM) ((medium += 1)) ;;
    LOW) ((low += 1)) ;;
    *) ((policy_errors += 1)) ;;
  esac

  ((total += 1))

  # TSV values are controlled policy strings and repository-relative paths.
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$rel" "$executable" "$class" "$risk" "$trigger" "$approval" "$owner" \
    "$control" "$rationale" "$status" >> "$registry"

  # Markdown escaping for the path and content-derived flags.
  safe_rel="${rel//|/\\|}"
  safe_control="${control//|/\\|}"
  printf '| `%s` | %s | %s | %s / %s | %s | %s<br><small>Static flags: %s</small> | %s |\n' \
    "$safe_rel" "$class" "$risk" "$trigger" "$owner" "$approval" \
    "$safe_control" "$flag_text" "$status" >> "$inventory"
done

cat >> "$inventory" <<'EOF'

## Required implementation gates

1. **Inventory is not approval.** No script may execute merely because it is listed
   or classified.
2. **Read-only checks first.** Only independently verified read-only checks may
   become automatic Cloud Build validation steps.
3. **Mutation requires an approved workflow.** Provisioning, migration, seeding,
   IAM, secret, storage and deployment changes must use their designated identity,
   scope, approval and evidence requirements.
4. **Adopt before create.** Existing manually provisioned resources must be
   inspected and adopted. No blind create, replace, reset, delete or overwrite.
5. **Database provider selection is mandatory.** Supabase is the default for
   shared PostgreSQL deployments. Cloud SQL is only for approved dedicated or
   standalone deployments.
6. **Migration credentials are separate.** Production migrations must use the
   approved migration identity and explicit migration connection, not ordinary
   runtime credentials.
7. **No broad executor.** Cloud Build remains the execution control plane.
   CS-IIME governs eligibility and safeguards. The Provisioning Orchestrator
   requests scripts only within authorised workflows. CFIPRE remains the
   provisioning-readiness authority.
8. **Re-review on change.** A changed script, changed hash, changed dependency,
   or changed policy requires re-review before prior approval can be relied upon.
9. **Unknown scripts fail closed.** New, renamed or unrecognised scripts are
   blocked until reviewed and explicitly registered.
10. **No self-approval.** The governance tool and policy changes require normal
    repository review and approval; this tool cannot approve its own changes.

## Known design issues to resolve before automation

- \`deploy/provision-postgresql-databases.sh\` and
  \`deploy/deploy-central-curriculum-textbook-databases.sh\` have potentially
  overlapping database provisioning/migration responsibilities. Establish a
  canonical boundary before either is automatically invoked.
- Textbook wrapper scripts must be checked for any fallback from
  \`MIGRATION_DATABASE_URL\` to runtime \`DATABASE_URL\`.
- \`scripts/provision-central-storage.sh\` must have verified dry-run and
  existing-bucket adoption behaviour before automated mutation.
- Composite installers must not conceal multiple mutating steps behind one
  approval.
- Static pattern detection can miss indirect effects through called programs,
  imported files, package scripts, APIs or dynamically constructed commands.
  Human source review remains mandatory.

## Integration contract for the later Cloud Build / CS-IIME / Orchestrator work

- Cloud Build may run this audit on repository changes and on a schedule.
- The generated TSV is assessment metadata, not an execution allow-list by itself.
- A separate reviewed approval record must bind at minimum: script path,
  immutable commit/blob or content hash, classification, environment, permitted
  operation, execution identity, approval reference, expiry/review date and
  verification requirements.
- CS-IIME must validate that approval record and the current script content
  before permitting an execution request.
- The Provisioning Orchestrator may request an eligible operation but cannot
  elevate its permissions or bypass CS-IIME policy.
- Cloud Build must independently enforce the approved identity, protected
  environment, approval gate, timeout, logs and evidence capture.
- No direct script execution from an application request or public endpoint.
EOF

cat > "$summary" <<EOF
Curriculum Server Shell Script Governance Audit
Generated UTC: $timestamp
Tool version: $VERSION
Repository root: $REPO_ROOT
Scripts discovered: $total
Risk totals: CRITICAL=$critical HIGH=$high MEDIUM=$medium LOW=$low
Unclassified/blocked: $unclassified
Review required: $manual_review
Policy errors: $policy_errors

All discovered scripts remain NOT APPROVED.
No discovered script was executed, sourced, modified, or chmodded.
Reports:
  $inventory
  $registry
EOF

printf '%s\n' "Governance audit completed."
printf 'Discovered: %s | Critical: %s | High: %s | Medium: %s | Low: %s | Unclassified: %s\n' \
  "$total" "$critical" "$high" "$medium" "$low" "$unclassified"
printf 'Inventory: %s\nRegistry: %s\nSummary: %s\n' "$inventory" "$registry" "$summary"
printf '%s\n' "Execution status: ALL SCRIPTS NOT APPROVED."

if [[ "$MODE" == "check" ]] && ((unclassified > 0 || policy_errors > 0)); then
  exit 2
fi

# Audit mode returns 2 while review is outstanding, allowing CI to distinguish
# "completed audit" from "fully classified/approved" without implying approval.
if ((unclassified > 0 || manual_review > 0)); then
  exit 2
fi
exit 0
