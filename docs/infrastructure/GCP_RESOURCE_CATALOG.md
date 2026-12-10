# Curriculum Server — Google Cloud Resource Catalog

- **Repository**: `beresdowds-afk/CurriculumServer-`
- **GCP Project**: `curious-subject-477114-e4`
- **Project Number**: `797788066041`
- **Primary Region**: `europe-west1`
- **Live Provisioning Status**: **BLOCKED BY BILLING / LIVE GCP VERIFICATION REQUIRED** *(Software specifications and adapters are complete; no live GCP resources were inspected or mutated in this preparation phase.)*

---

## 1. Resource Inventory & Ownership Map

| Resource Category | Logical Name | GCP Resource Type | Region / Scope | Owning Authority | Preserved Runtime Identity | Live Status |
|---|---|---|---|---|---|---|
| Core Project | `curious-subject-477114-e4` | Cloud Resource Manager Project | Global | CS-IIME (PIAM mandatory for new projects) | N/A | `LIVE GCP VERIFICATION REQUIRED` |
| Billing Link | Primary Billing Account | Cloud Billing Association | Global | CS-IIME (PIAM mandatory) | N/A | `BLOCKED BY BILLING` |
| Primary Database | `curriculum-postgres-primary` | Cloud SQL PostgreSQL 16 | `europe-west1` | CS-IIME (`cloud_sql_provisioning`) | `backend-runtime` (client) | `LIVE GCP VERIFICATION REQUIRED` |
| Frontend Service | `curriculum-server` | Cloud Run v2 Service | `europe-west1` | CS-IIME / GitHub WIF CI | `cs-frontend-runtime` *(migrated in repo from legacy `vertex-express`; live cutover pending)* | `LIVE GCP VERIFICATION REQUIRED` |
| Frontend Service | `curriculum-flow` | Cloud Run v2 Service | `europe-west1` | CS-IIME / GitHub WIF CI | `cf-frontend-runtime` | `LIVE GCP VERIFICATION REQUIRED` |
| Core API Service | `unified-backend` | Cloud Run v2 Service | `europe-west1` | CS-IIME / GitHub WIF CI | `backend-runtime` | `LIVE GCP VERIFICATION REQUIRED` |
| Provisioning Control Plane | `curriculum-provisioning-agent` | Cloud Run v2 Service | `europe-west1` | CS-IIME | `provisioning-agent-runtime` | `LIVE GCP VERIFICATION REQUIRED` |
| Container Registry | `curriculum-images` | Artifact Registry (Docker) | `europe-west1` | CS-IIME (`infrastructure_bootstrap`) | `curriculum-ci-deployer` (writer) | `LIVE GCP VERIFICATION REQUIRED` |
| Object Storage | `curriculum-server-assets-curious-subject-477114-e4` | Cloud Storage Bucket (UBLA + PAP enforced) | `europe-west1` | CS-IIME (`storage_provisioning`) | `backend-runtime` (`roles/storage.objectUser`) | `LIVE GCP VERIFICATION REQUIRED` |
| Private Networking | `cs-vpc-conn` | VPC Serverless Access Connector (`/28`) | `europe-west1` | CS-IIME (`networking_configuration`) | `unified-backend`, `provisioning-agent` | `LIVE GCP VERIFICATION REQUIRED` |
| Custom Domains & TLS | `curriculumserver.com.ng`, `curriculumflow.com.ng`, `api.curriculumserver.com.ng` | Cloud Run Domain Mappings + Google-managed SSL | `europe-west1` / Global | CS-IIME (`domain_management`) | N/A | `LIVE GCP VERIFICATION REQUIRED` |
| Secrets | `DATABASE_URL`, `CONTROL_PLANE_SECRET`, `GEMINI_API_KEY`, `PSP_WEBHOOK_SECRETS` | Secret Manager Secrets | Global / Regional | CS-IIME (metadata only; values populated out-of-band) | `backend-runtime` (per-secret accessor) | `LIVE GCP VERIFICATION REQUIRED` |
| CI Federation | `github-actions-pool` | IAM Workload Identity Pool & Provider | Global | CS-IIME (`infrastructure_bootstrap`) | `curriculum-ci-deployer` | `LIVE GCP VERIFICATION REQUIRED` |
| Distributed Coordinator | Cloud SQL (`control_plane.cs_tame_*`) or Memorystore Redis | PostgreSQL / Memorystore | `europe-west1` | CS-IIME + CS-TAME | `backend-runtime` | `LIVE GCP VERIFICATION REQUIRED` |

## 2. Central Infrastructure Authority Rule (WP-E)
All 11 application subsystems (`curriculum_server`, `curriculum_flow`, `unified_backend`, `provisioning_agent`, `cs_tame`, `database_management`, `feature_intelligence_engine`, `application_template_engine`, `messaging_services`, `payment_services`, `storage_services`) MUST submit machine-readable `InfrastructureRequirementsDeclaration` payloads to CS-IIME (`server/csiime/infrastructureRequirementsContract.ts`). Direct GCP provisioning outside CS-IIME is prohibited.

## 3. Parameters Requiring Live GCP Confirmation
- Actual live existence and configuration of every resource above in `curious-subject-477114-e4`.
- Actual Cloud SQL machine tier, `max_connections`, HA configuration (`REGIONAL` vs `ZONAL`), and automated backup/PITR retention.
- Actual DNS A/CNAME records and SSL certificate status for `curriculumserver.com.ng`, `curriculumflow.com.ng`, and `api.curriculumserver.com.ng`.
