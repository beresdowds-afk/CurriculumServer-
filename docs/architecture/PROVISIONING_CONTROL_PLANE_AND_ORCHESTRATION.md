# Provisioning Control Plane and Orchestration Architecture

## 1. Control Plane Interfaces
The control plane exposes abstract execution interfaces for infrastructure integration:
- **Project Factory Interface**: Manages customer GCP project creation, folder assignment, billing association, and security baseline application.
- **Infrastructure Deployer Interface**: Manages Cloud Run service deployments, container revisions, secret references, and health verification.
- **Domain Manager Interface**: Manages DNS records, custom domain verification, and SSL status monitoring.

## 2. Provisioning Lifecycle States
Provisioning jobs progress through a robust state machine:
`Draft` → `Submitted` → `Architecture Review` → `Awaiting Approval` → `Approved` (or `Rejected`) → `Ready for Execution` → `Executing` → `Awaiting Verification` → `Completed` (or `Failed` / `Rollback Required`).

## 3. Orchestration Engine (`curriculum-provisioning-orchestrator`)
Coordinates execution requests against authoritative architecture profiles, validates PIAM authorisations, tracks idempotency keys, handles retries, and records execution results prior to instance activation.

## 4. Database Provider Provisioning Governance
- **Approved Architecture Precedence**: Database-provider selection must follow the approved school or deployment architecture profile rather than hardcoded defaults.
- **Provider & Isolation Distinction**: The provisioning orchestrator must explicitly distinguish the selected database provider (**Supabase PostgreSQL** as the primary shared provider vs **Google Cloud SQL** as the retained standalone/dedicated alternative) and its isolation model (**shared-schema isolation**, **separate databases**, **separate Supabase projects**, or **standalone Cloud SQL**).
- **No Automatic Cloud SQL for Supabase Assignments**: Cloud SQL must **not** be provisioned automatically for any school or deployment assigned to Supabase. Existing Cloud SQL provisioning capabilities are retained for customer-owned GCP projects, independent deployments, and other approved standalone database arrangements.
- **Identifiable Deployment Record**: Each school deployment must carry an identifiable database provider, isolation arrangement, and ownership record.
- **Policy vs Implementation Separation**: These rules state the governing provisioning policy; live orchestration support for each provider and isolation model remains governed by the repository's verified implementation and acceptance status.
