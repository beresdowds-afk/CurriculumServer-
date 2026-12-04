# Phase 7 — PostgreSQL, Database Isolation and Customer-Selectable Storage Report

## 1. Executive Summary
Phase 7 establishes the authoritative relational database and customer-selectable storage architecture for **Curriculum Server** and **Curriculum Flow**. 

**Primary Design Mandate**: 
- **PostgreSQL 16 LTS** remains the exclusive, authoritative relational system of record for all control-plane activities, tenant governance, school membership, roles, ownership authorization, and academic instance records. Firebase must never replace PostgreSQL.
- **Centrally Governed Firebase Authentication & Firebase Storage**: Curriculum Server, Curriculum Flow, and all authorized school instances share **one** centrally governed Firebase Authentication environment (identity authentication only) and **one** centrally governed Firebase Storage service for shared platform and authorized school-instance files under backend-controlled tenant authorization and restrictive storage security rules. Automatic per-school Firebase projects, auth environments, or storage infrastructure are prohibited.
- **Firestore Expressly Excluded**: Firestore is not required and must not be provisioned, enabled, or added as an SDK dependency.
- **Preserved Provider-Independent Storage Adapters**: Existing Google Cloud Storage (`platform_storage`), Private Drive (`google_drive`, OneDrive, Dropbox), and Hybrid storage adapters remain intact and are not unnecessarily replaced.

### Approved Technology Responsibility Matrix

| Technology | Responsibility |
| :--- | :--- |
| **Firebase Authentication** | Central identity authentication (shared across Curriculum Server, Curriculum Flow, and all authorized school instances) |
| **Firebase Storage** | Centrally governed file/object storage with backend-controlled tenant authorization and restrictive security rules |
| **PostgreSQL** | Authoritative relational data and authorization records |
| **Firestore** | Not required; must not be provisioned |
| **WIF** | Keyless GitHub Actions authentication for approved GCP workflows |

---

## 2. Control-Plane Database Architecture

The central SaaS control plane operates on an authoritative PostgreSQL relational cluster (`curriculum_server_control_plane`) hosting durable partitioned records for:
- **Customers & Organisations**: Legal entities, administrative contacts, tax IDs, and sovereign licensing agreements.
- **Instances & Architecture Profiles**: Durable instance records bound to IIAPE architecture profile versions.
- **Application & Feature Registries**: Catalogued applications (`app_curriculum_flow`), versioned dependencies, and feature entitlements.
- **Provisioning Jobs & Infrastructure Inventory**: GCP Workload Identity provisioning audit logs and resource cost attribution tags.
- **Storage Configurations & Placement Rules**: Provider configs, quotas, retention schedules, and encrypted token references.
- **Domain Registrations & SSL Mappings**: NiRA `.sch.ng` domains, DNS records, and TLS certificate renewal states.
- **Subscriptions & Billing Ledger**: Amortization schedules, MRR/ARR, installment policies, and payment reconciliation logs.
- **Tamper-Evident Audit Ledger**: SHA-256 cryptographic hash chains verifying all privileged administrative operations.

---

## 3. Application Database Strategies

Depending on institutional workload, data density, and regulatory compliance, the IIAPE decision engine provisions one of three verified PostgreSQL isolation models:

### Strategy A: Shared PostgreSQL Infrastructure with Verified Tenant Isolation
- **Mechanism**: PostgreSQL Schema Namespace Isolation (`tenant_<tenantId>`) and Row-Level Security (RLS) policies (`current_setting('app.current_tenant_id')`).
- **Use Case**: Community primary, secondary day schools, and emerging academies (under 1,500 students).
- **Security & Performance**: Guaranteed cross-tenant isolation enforced at the database kernel level; pooled connections (10–50 max); Google-managed encryption at rest.

### Strategy B: Dedicated Database Resources on Cloud SQL
- **Mechanism**: Dedicated logical database (`db_<tenantId>_prod`) on a high-availability Cloud SQL PostgreSQL cluster with dedicated connection pools (25–150 connections).
- **Use Case**: Premier colleges, boarding schools, and multi-campus institutions with high concurrent CBT and bursary workloads.
- **Security & Performance**: Independent database user roles, schema isolation, and Customer-Managed Encryption Keys (CMEK).

### Strategy C: Dedicated Database Infrastructure in Customer GCP Project
- **Mechanism**: Sovereign PostgreSQL cluster deployed directly within the customer's dedicated Google Cloud project.
- **Use Case**: Sovereign school groups, state education ministries, and high-security institutions.
- **Security & Performance**: Complete hardware and project boundary isolation; hourly incremental backups and point-in-time recovery (PITR).

---

## 4. Provider-Independent Storage Management Service

Institutional document and media storage is completely decoupled from any single cloud vendor:

### Choice A: Private Drive (Customer-Owned Cloud)
- **Providers**: Google Drive (Google Workspace for Education), Microsoft OneDrive (Office 365 Education), and Dropbox Business.
- **Benefit**: Schools maintain complete data custody on their existing institutional cloud subscriptions. Transcripts and bursary receipts remain in the school's private cloud even if SaaS subscriptions change.

### Choice B: Platform Storage (Provisioned GCS Bucket)
- **Providers**: Encrypted Google Cloud Storage regional buckets (`europe-west2` / `africa-south1`).
- **Benefit**: Zero-setup, high-throughput media streaming for recorded video lessons, CBT anti-malpractice webcam feeds, and question bank assets with automated quota enforcement and lifecycle deletion policies.

### Choice C: Hybrid Storage Architecture
- **Benefit**: Best-of-both-worlds approach driven by automated placement rules:
  1. *Sensitive Legal & Transcripts*: Automatically written to customer's **Private Google Drive**.
  2. *Bursary Invoices & Official Receipts*: Automatically written to customer's **Private Google Drive**.
  3. *CBT Exam Anti-Malpractice Media*: Streamed to **Platform GCS** (180-day retention).
  4. *General Textbook PDFs & Lesson Slides*: Stored on **Platform GCS** (365-day retention).

---

## 5. Storage Security & Encrypted Token Vault

1. **Server-Side AES-256-GCM Vault**:
   - Refresh tokens and service account keys are encrypted using AES-256-GCM with SHA-256 derived master keys on the server backend (`ServerSecretVault`).
   - Plaintext credentials and tokens are **never sent to or stored in client-side browser storage** (no localStorage, sessionStorage, or unencrypted cookies).
2. **Revocable & Least-Privilege OAuth**:
   - Scopes are restricted to minimum necessary permissions (e.g., `https://www.googleapis.com/auth/drive.file` for Google Drive and `Files.ReadWrite.All` for Microsoft Graph).
   - Customers can revoke authorization at any time from their cloud provider admin console.
3. **Tenant-Aware Access & Quota Enforcement**:
   - Storage daemons enforce tenant context validation on every read/write operation.
   - Real-time quota alerts trigger warning states when usage reaches 80% and gracefully prevent storage overflow.

---

## 6. Migration and Disaster Recovery

- **Zero-Loss Portability**: The storage engine features a built-in migration adapter (`StorageAndDatabaseManager.startStorageMigration`) allowing seamless bulk transfers between Google Drive, OneDrive, and Google Cloud Storage.
- **Integrity Guarantee**: Every transferred document or media file undergoes SHA-256 cryptographic checksum verification, timestamp preservation, and access control parity.

---

## 7. Verification Results (Phase 7 & Central Storage Governance)

- `PostgreSQL Relational Authority Verification`: **AUTHORITATIVE** (PostgreSQL 16 LTS relational system of record; Firestore expressly excluded via static verification).
- `Database Tenant Isolation Verification`: **VERIFIED LOCALLY** (Schema namespaces and Forced RLS row-level policies verified).
- `Provider-Independent Customer Storage Verification`: **PRESERVED** (Private Drive, GCS Platform, and Hybrid adapters retained).
- `Central Firebase Storage Governance Verification`: **SPECIFICATION & BOUNDARY CHECKS VERIFIED; LIVE RUNTIME INTEGRATION NOT YET IMPLEMENTED** (shared central storage boundary and tenant-scoped path/rule validators implemented in `server/security/centralFirebaseArchitecture.ts`).
- `Encrypted Token Vault & Security Verification`: **VERIFIED LOCALLY** (AES-256-GCM encrypted tokens; zero client-side credential exposure).
- `Verified File Migration and Checksum Integrity`: **VERIFIED LOCALLY** (Lossless migration with SHA-256 validation verified).
