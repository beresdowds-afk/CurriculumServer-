# Production Deployment Runbook (Stages A–G)

> **CRITICAL:** Every stage below that mutates live infrastructure is **SEPARATELY GATED** and requires independent human authorization. **Do NOT execute raw `psql -f`**, do **NOT** pass placeholder PIAM approval references, and do **NOT** deploy `curriculum-scme` until all 15 gates pass with cryptographically verified evidence.

---

## Stage A — Clean Git Source Provenance Verification (Local Operator / CI)
**Gate:** Read-only. Required before any submission because `/app/applet` lacks `.git` metadata.
```bash
git clone https://github.com/beresdowds-afk/CurriculumServer-.git
cd CurriculumServer-
git checkout main && git pull --ff-only origin main
test -z "$(git status --porcelain)"
COMMIT_SHA="$(git rev-parse HEAD)"
echo "Verified clean main HEAD: ${COMMIT_SHA}"
```

## Stage B — Repository Static & Automated Verification Gate
**Gate:** Read-only. Must exit `0` with zero failures.
```bash
npm ci
npm run typecheck
npm run lint:eslint
npm run test:migrations:static
npm run verify:cicd-authority
npx tsx --test \
  server/verification/cloudBuildDeploymentPipeline.test.ts \
  server/verification/cloudBuildValidationPipeline.test.ts \
  server/verification/productionReadinessCompletion.test.ts \
  server/verification/stage41To43Remediation.test.ts \
  server/provisioning/fiveSuitesProvisioningAcceptance.test.ts \
  server/scme/scmeStandaloneExtraction.test.ts \
  server/verification/productionReadinessEvidenceIntegrity.test.ts \
  server/releasePipelineGovernance.test.ts
```

## Stage C — Central Database Migration Dry-Check & Execution (Supabase PG17, `:5432` ONLY)
**Gate:** Separate DBA / Release Approval required.  
**Prohibited:** Raw `psql -f`, Supavisor transaction pool (`:6543`).
```bash
# Use direct or session-capable PostgreSQL 17 connection (:5432), NEVER :6543
export MIGRATION_DATABASE_URL="postgresql://<direct-session-url>:5432/postgres"

# 1. Inspect current watermark and checksums (read-only)
npm run db:migrate:status

# 2. Apply pending forward-only migrations (097–108 as needed) transactionally under advisory lock
#    (EXECUTE ONLY AFTER SEPARATE HUMAN APPROVAL)
npm run db:migrate

# 3. Verify zero pending migrations and matching checksums
npm run db:migrate:status
```

## Stage D — Core Platform Cloud Build Dry-Run Validation (No Live Deploy)
**Gate:** Read-only dry-run with explicit deployer SA and `manual` context.
```bash
for SVC in unified-backend curriculum-server curriculum-flow; do
  gcloud builds submit . \
    --project=curious-subject-477114-e4 \
    --region=europe-west1 \
    --config="deploy/cloud-build/deploy-${SVC}.cloudbuild.yaml" \
    --service-account="projects/curious-subject-477114-e4/serviceAccounts/curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com" \
    --substitutions="_TRIGGER_CONTEXT=manual,_EXECUTE_DEPLOY=false,_MANUAL_DEPLOY_APPROVED=false,_APPROVAL_REF=UNSET,_COMMIT_SHA_OVERRIDE=${COMMIT_SHA}"
done
```

## Stage E — Core Platform Production Rollout (Preferred: Native Push-to-`main` Trigger)
**Gate:** Separate Production Release Approval per service.  
- **Preferred path:** Push/merge approved PR to `main` so native Cloud Build triggers (`curriculum-server-deploy`, `curriculum-flow-deploy`, `unified-backend-deploy`) supply native `$COMMIT_SHA` and `$BRANCH_NAME=main`.
- **Order:** `unified-backend` -> verify `/healthz` + `/api/health` -> `curriculum-server` -> `curriculum-flow`.
- **Emergency manual live path** (only with explicit CAB ticket `<CHANGE_REF>` and clean `main` checkout):
```bash
gcloud builds submit . \
  --project=curious-subject-477114-e4 \
  --region=europe-west1 \
  --config="deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml" \
  --service-account="projects/curious-subject-477114-e4/serviceAccounts/curriculum-ci-deployer@curious-subject-477114-e4.iam.gserviceaccount.com" \
  --substitutions="_TRIGGER_CONTEXT=manual,_EXECUTE_DEPLOY=true,_MANUAL_DEPLOY_APPROVED=true,_APPROVAL_REF=<CHANGE_REF>,_COMMIT_SHA_OVERRIDE=${COMMIT_SHA}"
```

## Stage F — Post-Deployment Health, Identity, and Ingress Verification
**Gate:** Verify on live Cloud Run after Stage E.
- Confirm `unified-backend` remains `--ingress=internal`, runtime SA `backend-runtime@...`, and `/healthz` + `/api/health` return `200` with exact `commitSha == ${COMMIT_SHA}`.
- Confirm `curriculum-server` (`cs-frontend-runtime@...`) and `curriculum-flow` (`cf-frontend-runtime@...`) domain mappings are unchanged and return `200` on `/healthz` and `/`.
- Confirm zero sibling revision drift and `/api/ready` returns `200` once central Supabase PG17 secrets are bound.

## Stage G — SCME Provisioning & Commissioning (SEPARATELY BLOCKED)
**Gate:** Separate Infrastructure + Security + PIAM Approvals required. Do **NOT** combine with Stages C–E.
1. Provision dedicated private-IP Cloud SQL PG17 instance `curriculum-scme-postgres` (`curriculum_scme` DB) via `deploy/cloud-build/provision-scme-cloud-sql.cloudbuild.yaml` (human-approved).
2. Create non-owner `scme_runtime_user`, bind Secret Manager secrets (`curriculum-scme-postgres-runtime-url`, `curriculum-control-plane-secret`, vault keys), and configure Cloud KMS key IAM for `scme-runtime@...`.
3. Apply SCME schema migrations to `curriculum_scme` and execute live cross-tenant credential isolation tests.
4. Collect signed live evidence for `GATE_01`, `GATE_02`, `GATE_05`–`GATE_10`, `GATE_13` and obtain a cryptographically signed `ScmePiamApprovalRecord` (`GATE_15`, `issuer === 'PIAM'`, `approver !== requester`).
5. Only after `scmeCommissioningGate.ts` passes all `15/15` gates, authorize `deploy-curriculum-scme.cloudbuild.yaml` (`_SCME_COMMISSIONING_APPROVED=true`, `_EXECUTE_DEPLOY=true`).

## Rollback Procedure
- Cloud Run: shift 100% traffic back to the recorded `previousRevision` (`gcloud run services update-traffic <service> --to-revisions=<prev>=100 --region=europe-west1 --project=curious-subject-477114-e4`).
- Database migrations: migrations are forward-only; never rewrite applied SQL checksums or drop historical tables in production. Use a verified forward-only corrective migration (or point-in-time recovery snapshot approved by DBA/PIAM).
