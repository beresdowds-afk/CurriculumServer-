# Production Rollback and Recovery Runbook

**Scope:** Cloud Run services, Supabase PostgreSQL 17 central database, standalone school Cloud SQL databases, SCME vault/KMS keys, and CS-IIME governed operations.  
**Targets:** Proposed RPO `<= 5 minutes` (PITR), Proposed RTO `<= 60 minutes` (live DR drill required under `OPS-04` to measure actual RPO/RTO).

---

## 1. Cloud Run Application Rollback (Zero-Downtime Revision Shift)
1. Identify the last verified revision via:
   `gcloud run revisions list --service=<SERVICE> --project=curious-subject-477114-e4 --region=europe-west1`
2. Shift 100% traffic to the prior known-good revision:
   `gcloud run services update-traffic <SERVICE> --project=curious-subject-477114-e4 --region=europe-west1 --to-revisions=<KNOWN_GOOD_REVISION>=100`
3. Independently verify health via private probe (`unified-backend`, `curriculum-scme`) or HTTPS health endpoint (`curriculum-server`, `curriculum-flow`).
4. Never weaken `--ingress=internal` or `--no-allow-unauthenticated` during incident recovery.

## 2. Database Migration & Disaster Recovery Policy
- **Immutable History:** Historical SQL migrations `001–090` (including checksum-sensitive `081`) MUST NEVER be edited, deleted, or renumbered.
- **Forward-Fix Preferred:** Application/schema regressions are remediated via a new additive forward-fix migration (`091+`) validated on ephemeral PG17 first.
- **Point-in-Time Recovery (PITR) Drill & Restore:**
  1. Always restore/clone into an isolated non-production target (`curriculum-postgres-dr-verify` or isolated Supabase branch/project) FIRST — never overwrite live primary directly without human approval.
  2. Verify migration table parity (`001–090`), Forced RLS policies on tenant tables, row counts, and tamper-evident audit hash chains (`verifyAuditChain()`).
  3. Record measured RPO, RTO, and operator sign-off in the CS-IIME ledger.

## 3. Secret & KMS Key Incident Recovery
- **Compromised Secret:** Rotate Secret Manager version (`curriculum-control-plane-secret`, OIDC, PIAM, or DB credentials) using managed Secret Manager versioning; redeploy affected Cloud Run revisions; disable compromised prior secret version only after verifying zero active consumers.
- **KMS Audit Signer / SCME Master Key:** Never destroy primary key versions; create a new `ENABLED` CryptoKeyVersion, update active version pointer (`AUDIT_SIGNING_KMS_ACTIVE_KEY_VERSION` / `STORAGE_VAULT_ACTIVE_KEY_ID`), retain historical versions in `ENABLED` (verify-only) state so historical audit signatures remain verifiable.

## 4. CS-IIME Partial Failure & Compensation
- Every governed operation writes execution checkpoints (`CsIimeExecutionCheckpointRecord`) and idempotency keys.
- Reconcile in-flight provider state via read-only GET before retrying; reversible non-production creations roll back via PIAM-approved decommission (`curriculum-csiime-destructive-decommission`); irreversible mutations transition to `MANUAL_RECOVERY_REQUIRED` with explicit runbook escalation.
