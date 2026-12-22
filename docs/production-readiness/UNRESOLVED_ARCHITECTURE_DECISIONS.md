# Unresolved Architecture Decisions Register

**Policy:** AI Studio MUST NEVER silently resolve architectural decisions or invent speculative infrastructure/secrets. Each decision below remains formally isolated and deployment-blocked until ratified by the designated governance authority.

---

## ADR-SCME-DB-001 — Standalone `curriculum-scme` Database Provider Architecture

- **Status:** `BLOCKED_ARCHITECTURE_DECISION` (Blocking `curriculum-scme` deployment; central `unified-backend` remains cleanly on Supabase PostgreSQL)
- **Existing Configuration in Repository:**
  - `unified-backend-service.yaml` runs central Curriculum Server and transitional embedded SCME on **Supabase PostgreSQL** (`DATABASE_PROVIDER=supabase_postgres`, `DATABASE_POOL_MODE=supavisor_transaction`, `PGSSLMODE=verify-full`).
  - Standalone `curriculum-scme` has active fail-closed **Cloud SQL PostgreSQL 17** (`curriculum_scme`, zero Supabase fallback) enforcement across 6 files: `deploy/cloud-run/curriculum-scme-service.yaml`, `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml`, `server/scme/scmeDatabaseRuntime.ts`, `server/scme/scmeCommissioningGate.ts`, `server/tenantDatabaseProvisioner.ts`, and `server/scme/scmeStandaloneExtraction.test.ts`.
- **Competing Options:**
  1. **Option A — Move Standalone `curriculum-scme` to Dedicated Supabase PostgreSQL Project/Schema:** Aligns with Supabase-first central DB strategy and avoids shared Cloud SQL instance overhead, *but* requires formal approval of new Secret Manager secret names, Supavisor vs direct connection rules for SCME outbox locks, tenant isolation boundary proof, and updating the 6 fail-closed Cloud SQL guards.
  2. **Option B — Ratify Dedicated Cloud SQL PostgreSQL 17 (`curriculum_scme`) Security Exception (Current Codebase Implementation):** Keeps cryptographic vault metadata and durable SCME outbox inside GCP private VPC (Cloud SQL Auth Proxy + IAM + KMS within `curious-subject-477114-e4`), minimizing external network egress for Tier-0 secret metadata, *but* requires confirming live Cloud SQL instance naming (`curriculum-postgres-prod` vs `curriculum-postgres-primary`), Cloud SQL cost approval, and explicit architectural exception sign-off alongside the Supabase central DB.
- **Security & Tenant Isolation Implications:** Option B keeps SCME database traffic strictly inside GCP's private boundary with zero public internet traversal; Option A consolidates operational tooling under Supabase but requires verified TLS `verify-full`, network allowlisting, and strict isolation from central Curriculum Server tables.
- **Recommendation:** Ratify **Option B** for Tier-0 SCME cryptographic isolation if `curriculum-postgres-prod` is already provisioned and budgeted; otherwise approve **Option A** with an explicit Supabase SCME isolation specification and approved Secret Manager identifiers before modifying the 6 fail-closed files.
- **Approval Authority:** Architecture Governance Board + Security Lead.

---

## ADR-PROV-RUNTIME-002 — Standalone School Provisioning Component Runtimes & Cloud Workflows

- **Status:** `BLOCKED_PREREQUISITE` (Blocking `curriculum-provisioning-agent`, `curriculum-project-factory`, `curriculum-infrastructure-deployer`, `curriculum-domain-manager`, and Cloud Workflows)
- **Existing State:** Business logic libraries exist (`server/cipaAgentService.ts`, `server/csiime/projectProvisioningWorkflow.ts`, `server/csiime/gcpInfrastructureExecutionService.ts`, `server/csiime/gcpDomainAdapters.ts`), while live `curriculum-provisioning-agent` runs `gcr.io/cloudrun/placeholder` and `0` `.workflows.yaml` files exist in the repository.
- **Decision Required:** Approve the minimal container entrypoints, Dockerfiles, Cloud Run Service/Job YAML manifests, retry/idempotency contracts, IAM bindings, and coordinating Cloud Workflows YAML proposed in `docs/stage-4/PROVISIONING_COMPONENT_ACCEPTANCE.md` before implementation and deployment.
- **Approval Authority:** Provisioning Engineering Lead + Cloud Infrastructure Lead.
