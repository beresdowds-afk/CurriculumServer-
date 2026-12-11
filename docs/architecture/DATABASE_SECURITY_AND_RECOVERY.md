# Database Security and Recovery Architecture

> **Governing Provider Scope:** **Supabase PostgreSQL** is the primary and default database provider for shared platform data and shared school deployments (distinguishing shared-schema isolation, separate databases, and separate Supabase projects). **Google Cloud SQL** is retained as an alternative provider for approved standalone or dedicated database deployments and is never auto-provisioned for Supabase-assigned deployments. See `docs/postgresql-foundation.md`.

## 1. Runtime Identities & Permissions
- **Application Runtime Role (`curriculum_runtime` / restricted application role)**: Restricted permissions to execute DML (`SELECT`, `INSERT`, `UPDATE`, `DELETE`) on operational tables. No DDL privileges (`DROP`, `ALTER`), non-owner, `NOSUPERUSER`, `NOBYPASSRLS`.
- **Migration Role (separate privileged migration credential)**: Granted schema migration privileges (`CREATE`, `ALTER`) used exclusively during controlled migration pipelines; never shared with runtime workloads.
- **Superuser Prohibition**: PostgreSQL superuser credentials (`postgres`, `supabase_admin`, or `service_role`) are strictly restricted from runtime application connections.

## 2. Multi-Tenant Isolation & Row-Level Security (RLS)
- Tenant isolation is enforced at the application service layer via parameterized queries requiring `instance_id` or `tenant_id` and verified server-side authorization contexts.
- PostgreSQL Row-Level Security (RLS) policies (`ENABLE + FORCE ROW LEVEL SECURITY`) protect shared operational and control-plane tables using transaction-local verified contexts to prevent cross-tenant data leaks.

## 3. Backup and Recovery Expectations
- **Automated Backups**: Daily automated snapshots with point-in-time recovery (PITR) targets verified against the selected provider plan (Supabase plan/PITR add-on for shared deployments; Cloud SQL backup/PITR configuration for standalone deployments).
- **High Availability**: Regional HA / provider-managed resilience configured and independently verified prior to production sign-off.
- **Deletion Protection**: Enabled on all production standalone Cloud SQL instances and protected at the project/organization governance layer on Supabase deployments to prevent accidental termination.
