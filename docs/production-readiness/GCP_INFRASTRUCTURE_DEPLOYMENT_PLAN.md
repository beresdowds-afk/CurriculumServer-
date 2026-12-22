# GCP Infrastructure Deployment Plan

**Project:** `curious-subject-477114-e4` (`797788066041`) | **Region:** `europe-west1`  
**Machine-Readable Dependency Graph:** `docs/production-readiness/infrastructure-dependency-inventory.json`

---

## 1. Core Cloud Run Services (Repository Validated, Pending Live Commissioning)

| Service | Manifest | Cloud Build Trigger | Image Destination (`curriculum-registry/...`) | Runtime SA | Ingress | DB / Key Dependencies |
| :--- | :--- | :--- | :--- | :--- | :---: | :--- |
| `curriculum-server` | `deploy/cloud-run/curriculum-server-service.yaml` | `curriculum-server-deploy` | `curriculum-registry/curriculum-server` | `cs-frontend-runtime` | `all` | Proxies via VPC/OIDC to `unified-backend`; zero direct DB access |
| `curriculum-flow` | `deploy/cloud-run/curriculum-flow-service.yaml` | `curriculum-flow-deploy` | `curriculum-registry/curriculum-flow` | `cf-frontend-runtime` | `all` | Proxies via VPC/OIDC to `unified-backend`; zero direct DB access |
| `unified-backend` | `deploy/cloud-run/unified-backend-service.yaml` | `unified-backend-deploy` | `curriculum-registry/unified-backend` | `backend-runtime` | **`internal`** | Central Supabase PG17 (`supavisor_transaction`, `verify-full`), Cloud KMS audit signer, Secret Manager bundle, Vertex AI |
| `curriculum-scme` | `deploy/cloud-run/curriculum-scme-service.yaml` | `curriculum-scme-deploy` | `curriculum-registry/curriculum-scme` | `scme-runtime` | **`internal`** | **Gated closed** (`_SCME_COMMISSIONING_APPROVED=false`, `_EXECUTE_DEPLOY=false`) pending DB ADR + 9-gate checklist |

---

## 2. Provisioning Components & Cloud Workflows (`BLOCKED_PREREQUISITE`)

| Component | Current Repository State | Required Runtime Artifacts Before Live Deploy | Deployment Status |
| :--- | :--- | :--- | :---: |
| `curriculum-provisioning-agent` | In-process library `server/cipaAgentService.ts` | Standalone HTTP entrypoint, Dockerfile, build script, Cloud Run manifest | `BLOCKED_PREREQUISITE` |
| `curriculum-project-factory` | Library `server/csiime/projectProvisioningWorkflow.ts` | Job entrypoint, Dockerfile, Cloud Run Job YAML, retry/idempotency spec | `BLOCKED_PREREQUISITE` |
| `curriculum-infrastructure-deployer` | Library `server/csiime/gcpInfrastructureExecutionService.ts` | Job entrypoint, Dockerfile, Cloud Run Job YAML | `BLOCKED_PREREQUISITE` |
| `curriculum-domain-manager` | Library `server/csiime/gcpDomainAdapters.ts` + DNS TXT verifier | Job entrypoint, Dockerfile, Cloud Run Job YAML | `BLOCKED_PREREQUISITE` |
| `school-provisioning-orchestrator` | 0 `.workflows.yaml` files | Cloud Workflows YAML orchestrating the 4 Jobs fail-closed | `BLOCKED_PREREQUISITE` |

---

## 3. Networking, Private Connectivity & Domains

- **Preserved Domains (Zero Live DNS Mutation):** `curriculumserver.com.ng`, `www.curriculumserver.com.ng`, `curriculumflow.com.ng`, `www.curriculumflow.com.ng`.
- **Internal Ingress Enforcement:** `unified-backend` and `curriculum-scme` MUST remain `run.googleapis.com/ingress: internal` with `--no-allow-unauthenticated`.
- **Authorized Private Probe Mechanism:** Execute `scripts/gcp-acceptance/verify-private-backend-connectivity.ts` exclusively from an authorized VPC bastion or Cloud Build private worker pool peered to the VPC, using short-lived Google OIDC identity tokens scoped to the target Cloud Run audience. Never weaken `--ingress=internal` to `all` for testing.

---

## 4. Legacy Trigger & Service Account Hygiene (Live Review Only)

- **Obsolete Triggers Flagged in `deployment-triggers.yaml`:** `cloudrun-curriculumserver--git2-europe-west1-beresdowds-afk-vtw` and `cloudrun-curriculum-server-git-africa-south1-east-forte-fabrhfg` are marked for operator deletion during Stage C only after authoritative replacement triggers are verified live.
- **No Premature Deletions:** Existing service accounts (`vertex-express`, standalone provisioning SAs) are NOT deleted automatically; detach/retire only after live IAM evidence review and human approval.
