# Curriculum Server & Curriculum Flow — Target System Architecture

## 1. Executive Architecture Overview
Curriculum Server is a multi-architecture SaaS provisioning and control-plane platform designed to manage educational institutions, school groups, and multi-campus foundations. Curriculum Flow is the education operating system application family running on top of Curriculum Server.

### Key Architectural Principles
- **Separation of Control Plane and Workloads**: Curriculum Server manages customer lifecycle, tenant provisioning, application registries, feature entitlements, domain routing, and infrastructure governance. Curriculum Flow provides the operational school ERP features (admissions, attendance, CBT, bursary, report cards).
- **Unified Backend**: A single securely governed backend service (`server.ts` / API endpoints) serves both frontends with strict server-side tenant isolation and RBAC.
- **PostgreSQL Control & Operational Plane (Governing Database Provider Policy)**: Authoritative relational storage (`curriculum_platform` database) utilizing separate schemas for `control_plane` and `curriculum_flow`. **Supabase PostgreSQL** is the primary and default provider for shared platform data and shared school database arrangements (supporting distinct **shared-schema isolation**, **separate databases**, and **separate Supabase projects** under the approved isolation architecture). **Google Cloud SQL** provisioning capability is retained as an alternative provider for standalone or dedicated database deployments (such as customer-owned GCP projects or other approved independent deployments) and must never be provisioned automatically for deployments assigned to Supabase. See `docs/postgresql-foundation.md`.
- **Intelligent Instance Architecture & Provisioning Engine (IIAPE)**: Recommends appropriate deployment topologies (shared multi-tenant, dedicated Cloud Run services, dedicated GCP projects) and database-provider/isolation selections based on scale, ownership, and security requirements.
- **Privileged Infrastructure Authorisation Manager (PIAM)**: Enforces human-in-the-loop approvals for sensitive infrastructure operations (project creation, billing association, custom domain assignment).

---

## 2. Existing Application Audit & Classification

| Component / Subsystem | Implementation Status | Operational Readiness |
| :--- | :--- | :--- |
| **Curriculum Server Control Plane Frontend** | Implemented | Operational (Dashboard, Portals, IIAPE, Billing) |
| **Curriculum Flow Education App Frontend** | Implemented | Operational (23 modular school ERP tabs & CBT) |
| **Unified Backend API (`server.ts`)** | Implemented | Operational (Express middleware, mock DB fallback, health checks) |
| **PostgreSQL Database Integration** | Designed / Migrations Prepared (Live Acceptance Pending) | Standard PostgreSQL driver targeting Supabase PostgreSQL (primary shared) with retained Cloud SQL capability (standalone/dedicated) |
| **Instance Architecture Profiles & IIAPE** | Implemented | Operational (Interactive simulator & recommender) |
| **Domain Management & Routing** | Implemented | Operational (Registrar simulation & DNS checks) |
| **Provisioning & PIAM Authorisation** | Implemented | Operational (Approval workflows & audit logs) |
| **Google Cloud Live Infrastructure Execution** | Restricted (By Design) | Out of AI Studio scope; integration contracts prepared |

---

## 3. Frontend Application Separation
- **Curriculum Server (`/apps/curriculum-server` or main SaaS control plane)**: Focuses on SaaS administration, customer accounts, subscription billing, domain registrar integration, IIAPE recommendations, and provisioning orchestration.
- **Curriculum Flow (`/apps/curriculum-flow` or `/src`)**: Focuses on school management operations, NERDC curriculum alignment, teacher delivery tracking, CBT examination kiosks, attendance, and bursary accounting.

## 4. Central Shared-Services Foundation (Stage 1)

The backend maintains a versioned registry for `central_curriculum`, `central_textbooks`, and `central_vehicle_tracking`. Curriculum and textbook services are registered but unavailable until their central databases and operational adapters are provisioned. Vehicle tracking is explicitly planned/deferred; GPS ingestion, telemetry, and tracking operations are not implemented.

Tenant-facing discovery, authorization, and health foundations are under `/api/v1/shared/{curriculum,textbooks,vehicle-tracking}`. They require the existing signed tenant session, active database-verified membership, a tenant-owned active application instance, a declared `centralServiceDependencies` entry, an explicit database-backed permission, and a non-expired, non-revoked platform entitlement. Requests and entitlement lifecycle changes are audited; entitlement administration uses the existing platform-administrator and signed control-plane transaction mechanisms. The entitlement table is forced through PostgreSQL RLS.

Central curriculum and textbook records are not stored as school-owned records by this foundation. School-instance Question Bank, examinations, assessment, and CBT remain instance-owned. Application service dependencies are recorded separately from locally provisioned capabilities; this extends the configuration contract without implementing the later Application Builder workflow.

## 5. Authoritative Runtime Traffic Management — CS-TAME

**CS-TAME** (Curriculum Server Traffic Allocation, Management and Enforcement Engine) is the single authoritative central runtime traffic-management and resource-allocation engine across Curriculum Server, Curriculum Flow, all provisioned school instances (both shared multi-tenant and dedicated deployments), Central AI Gateway, shared platform services, and background workers.

- **Key Isolation**: Enforces 5-dimension traffic keys (`platform_id + tenant_id + application_instance_id + service_id + capability_id`) strictly from verified server-side tenant identities.
- **Distributed Coordination**: Supports Memorystore for Redis (`RedisRespCoordinator`) and PostgreSQL (`PostgresDistributedCoordinator`) with circuit-breaking fail-closed protection for critical operations.
- **Separation of Concerns**: CS-TAME governs runtime quotas, concurrency leases, fair multi-tenant workload scheduling, noisy-neighbour isolation, routing policy checks, and traffic intelligence. Infrastructure mutations recommended by CS-TAME are executed exclusively by **CS-IIME** under PIAM human approval.
- **Reference Specifications**: See `CS_TAME_CURRENT_STATE_AUDIT.md`, `CS_TAME_TARGET_ARCHITECTURE.md`, `CS_TAME_INTEGRATION_CONTRACTS.md`, `CS_TAME_DATABASE_DESIGN.md`, `CS_TAME_GCP_INFRASTRUCTURE_REQUIREMENTS.md`, `CS_TAME_SECURITY_MODEL.md`, `CS_TAME_OPERATIONS_RUNBOOK.md`, and `CS_TAME_ACCEPTANCE_REPORT.md`.

