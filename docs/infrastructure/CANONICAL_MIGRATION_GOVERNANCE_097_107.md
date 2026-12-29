# Canonical Migration Governance (097–107 and Workspace 108)

**Registry File:** `packages/shared-types/src/canonicalMigrationRegistry.ts`  
**Registry Version:** `2026.12.29-m108` (upgraded from stale `2026.12.25-m096`)  
**Static Verifier:** `scripts/verify-migrations-static.ts`  
**Authoritative Runner:** `server/db/migrate.ts` + `server/db/migrations.ts` (`pg_advisory_lock(1_940_861_112)`, transactional per-migration `BEGIN`/`COMMIT`, checksum validation, ambiguous-COMMIT reconnect recovery, safe SQLSTATE diagnostics, hard rejection of Supavisor `:6543`).

> **Scope Note:** In addition to migrations `097`–`107`, the workspace already contains `108_asam_tdaa_device_onboarding_qr_commissioning_and_reconciliation.sql` (added by the ASAM/TDAA onboarding remediation). All 12 files (`097`–`108`) are registered so disk and registry stay 100% synchronized (`unregisteredDiskFiles: 0`, `missingRegistryFiles: 0`, `duplicateVersions: 0`).

---

## 1. Historical Preservation Guarantee

- Frozen historical migrations `001`–`096` were **NOT** edited and their checksums remain intact.
- Authorization helper predicates verified in `079_supabase_postgres_pgcrypto_and_rls_compatibility.sql`:
  - `production.verified_authorization_context_kind()`
  - `production.current_tenant_id()`
  - `production.is_verified_control_plane_context()`
  - All are `SECURITY DEFINER`, `STABLE`, use `SET search_path = pg_catalog, public, extensions, production, control_plane`, and rely on portable `hmac()`.

---

## 2. Registered Migrations 097–108

| Version | Filename | Database Target | Standalone Safe | Owner Domain | Key Security Controls |
|---:|---|---|---|---|---|
| 097 | `097_examination_production_readiness_hardening.sql` | `both_control_plane_and_school_db` | Yes | `question_bank_assessment` | Unified question formats and lifecycle constraints |
| 098 | `098_central_ai_vertex_production_readiness.sql` | `control_plane_central_db` | No | `central_ai_gateway` | Emergency shutdown, atomic quota reservation/settlement, Forced RLS |
| 099 | `099_f0_sirat_scme_security_boundary.sql` | `both_control_plane_and_school_db` | Yes | `f0_scme_security_boundary` | Workload bindings, commissioning state ledger prohibiting SCME DB reuse, Forced RLS |
| 100 | `100_csuid_and_teachers_suite_bridge.sql` | `both_control_plane_and_school_db` | No | `csuid_teachers_suite_bridge` | CSUID identity, TRCN registry, 1:1 Teacher Suite bridge, F18 publications, Forced RLS |
| 101 | `101_f19_assignment_homework_management.sql` | `both_control_plane_and_school_db` | Yes | `assignment_homework_management` | Isolated marking schemes, CMag outbox, immutable submission hash, Forced RLS |
| 102 | `102_asam_tdaa_staff_attendance.sql` | `both_control_plane_and_school_db` | Yes | `asam_tdaa_staff_attendance` | Geofences, twin devices, signed event ledger, workstation sessions, exeats |
| 103 | `103_cmag_educational_content_distribution.sql` | `control_plane_central_db` | No | `central_messaging` | NDPA consents, distribution batches, hashed secure links, Forced RLS |
| 104 | `104_remediation_asam_outbox_trcn_and_teacher_school_association.sql` | `both_control_plane_and_school_db` | No | `asam_tdaa_staff_attendance` | ASAM durable snapshots, nonces, outbox, teacher-school associations, TRCN evidence, Forced RLS |
| 105 | `105_durable_website_and_homepage_management.sql` | `both_control_plane_and_school_db` | Yes | `website_management` | 5 tables, Forced RLS, `REVOKE ALL FROM PUBLIC`, `verified_authorization_context_kind() = 'tenant'` |
| 106 | `106_cs_iam_durable_governance_and_policy_store.sql` | `control_plane_central_db` | No | `central_iam_governance` | 6 tables, Forced RLS, `REVOKE ALL FROM PUBLIC`, `is_verified_control_plane_context()` |
| 107 | `107_school_admin_and_hr_production_readiness.sql` | `both_control_plane_and_school_db` | Yes | `school_administration_hr` | `staff_lifecycle_history` Forced RLS, `REVOKE ALL FROM PUBLIC`, `prevent_tenant_id_change_trg`, `staff_lifecycle_history_immutable_trg` |
| 108 | `108_asam_tdaa_device_onboarding_qr_commissioning_and_reconciliation.sql` | `both_control_plane_and_school_db` | Yes | `asam_tdaa_staff_attendance` | 4 tables (OTP refs, location consents, QR commissioning, reassignments), Forced RLS, `REVOKE ALL FROM PUBLIC` |

---

## 3. Verified SHA-256 Checksums (105–108, Measured by `npm run test:migrations:static`)

| Version | SHA-256 | Forced RLS | `REVOKE ALL FROM PUBLIC` | Append-Only Trigger |
|---:|---|---|---|---|
| 105 | `7f7ff6373036226ff0bfe8c1b12d3463539d9886dcb77b590a4cd78b6b4f0258` | Yes | Yes | **No** (see Section 4) |
| 106 | `d0781ed575765df48a4e563116f97a01ab25bd52e22327f3933d9306df2561c2` | Yes | Yes | **No** (see Section 4) |
| 107 | `337c4274f86e3d1f611251fe7d1246d750f40c3f92c25248471b8e04c869bace` | Yes | Yes | Yes (`staff_lifecycle_history_immutable_trg`) |
| 108 | `2c889cb6330c881c7ac499c11c26e28e9247d278c98e079be9cf8cdf5de78f9c` | Yes | Yes | N/A |

---

## 4. Documented Non-Blocking Hardening Backlog (Do NOT Edit 105/106)

1. **Migration 105 (`production.website_versions`, `production.website_audit_logs`):** Comments describe these tables as immutable/tamper-evident, and Forced RLS + `REVOKE ALL FROM PUBLIC` are present, **but no `BEFORE UPDATE OR DELETE` immutability trigger exists** (and `tenant_id` is `TEXT` without `prevent_tenant_column_change()`). Remediate via a forward-only Migration `109` rather than modifying `105`.
2. **Migration 106 (`control_plane.csiam_audit_events`):** Enforces Forced RLS + `production.is_verified_control_plane_context()`, **but lacks a `BEFORE UPDATE OR DELETE` append-only trigger**. Remediate via a forward-only Migration `109`.
3. **Frozen Historical Warnings (`051`, `054`, `057`, `080`):** Preserved byte-for-byte; `051`/`057`/`080` policies were remediated forward-only in `092`, and `054` carries legacy top-level `BEGIN/COMMIT`.

---

## 5. Required Execution Rule (Reject Raw `psql -f`)

Raw `psql -f` commands targeting only `105` and `106` are **prohibited** for production rollouts because they:
- Bypass `pg_advisory_lock(1_940_861_112)` concurrency serialization.
- Bypass `schema_migrations` checksum ledger recording.
- Bypass Supavisor `:6543` rejection checks.
- Silently omit `097`–`104`, `107`, and `108` if previously unapplied.

All migrations MUST run exclusively through `npm run db:migrate:status` followed by `npm run db:migrate` using a direct/session-capable PostgreSQL connection (`:5432`, never `:6543`).
