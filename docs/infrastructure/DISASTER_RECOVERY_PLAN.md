# Disaster Recovery Plan (`CS-PROD-10`)

> **Repository**: `beresdowds-afk/CurriculumServer-`  
> **GCP Project**: `curious-subject-477114-e4` (Project Number `797788066041`) | **Region**: `europe-west1`  
> **Software Framework & Isolated Test Status**: `IMPLEMENTED AND INTEGRATION TESTED` (`server/dr/disasterRecoveryEngine.ts`, `server/dr/disasterRecovery.test.ts`)  
> **Live Cloud SQL Backup / PITR / Restore Drill Status**: `NOT EXECUTED` (`BLOCKED BY BILLING` — `L3-GATE-06`)

---

## 1. Proposed Recovery Objectives (Unverified Live)

> **CRITICAL NOTICE**: All figures below are **proposed engineering targets** (`PROPOSED_ENGINEERING_TARGETS_UNVERIFIED_LIVE` in `server/dr/disasterRecoveryEngine.ts`). None have been confirmed or timed on a live Cloud SQL instance due to the active billing hold.

| Objective / Control | Proposed Engineering Value | Live Confirmation Required |
|---|---|---|
| **RPO (Recovery Point Objective)** | `5 minutes` (via Cloud SQL PITR WAL archiving) | Live `pointInTimeRecoveryEnabled` & WAL ship lag |
| **RTO (Recovery Time Objective)** | `60 minutes` (isolated clone, verification, cutover) | Live measured clone + verification duration at production data size |
| **Automated Backup Retention** | `30 days` daily automated encrypted backups | Live Cloud SQL `backupConfiguration.backupRetentionSettings.retainedBackups` |
| **PITR Transaction Log Retention** | `7 days` continuous binary/WAL transaction logs | Live Cloud SQL `transactionLogRetentionDays` |
| **Backup Locality** | Primary `europe-west1` + secondary EU multi-region archive | Live Cloud SQL `backupConfiguration.location` |
| **High Availability Topology** | `REGIONAL` (primary + standby across zones in `europe-west1`) | Live Cloud SQL `availabilityType` & measured failover time |
| **Restore Verification Cadence** | Monthly isolated non-production restore drill + pre-release major migration drill | Scheduled post-billing enablement |
| **Recovery Owner** | Platform SRE / Database Reliability Lead | Operational roster confirmation |
| **Recovery Authorization** | Dual-control: Platform Admin with verified privileged MFA (`CS-PROD-04` AAL2/AAL3) + verified PIAM recovery approval (`CS-PROD-03`) | Live IdP OIDC JWKS & external PIAM endpoint confirmation |

### Escalation Chain
1. **L1**: On-Call Platform Engineer — incident triage, blast-radius containment, declaration within 10 minutes.
2. **L2**: Platform Engineering Lead & Security Officer — PITR target selection, dual-control MFA + PIAM authorization sign-off.
3. **L3**: Executive Incident Commander & Affected School Tenant Communications Lead — cutover approval and tenant status communications.

---

## 2. Implemented Software DR Capabilities (`server/dr/disasterRecoveryEngine.ts`)

All 10 engineering DR modules are implemented and covered by Level 1/Level 2 tests in `server/dr/disasterRecovery.test.ts` (strictly `dryRunOnly: true`, `liveExecutionPerformed: false`):

1. **Backup Metadata Validation (`validateBackupMetadata`)**:
   - Rejects non-`SUCCESSFUL` backups, unencrypted backups, malformed SHA-256 schema checksums, non-positive sizes, wrong project/instance IDs, stale backups exceeding max age, migration version regressions, and invalid PITR WAL windows.
2. **PITR & Full Restoration Manifest Generation (`createRecoveryManifest`)**:
   - Supports `FULL_INSTANCE_RESTORE`, `POINT_IN_TIME_RECOVERY`, and `TENANT_ISOLATED_RECOVERY`.
   - **Hard Safety Guard**: Forbids in-place overwrite of the primary production instance (`targetInstanceName === sourceInstanceName` is rejected).
   - Validates `pitrTargetTimestampIso` lies strictly within `[earliestPitrTimestampIso, latestPitrTimestampIso]`.
   - Requires verified `mfaAssuranceVerified === true` and `piamApprovalId` before issuing an executable manifest.
3. **Dry-Run Restore Procedure Orchestration**:
   - Emits deterministic step-by-step recovery plans with cryptographic manifest hashes (`manifestHashSha256`) and explicit `dryRunOnly: true` / `liveExecutionPerformed: false` flags.
4. **Tenant-Isolated Recovery Planning**:
   - Scopes extraction/restoration to explicitly enumerated `targetTenantIds`, verifying non-target tenant rows remain completely isolated and untouched.
5. **Interrupted School Provisioning Reconciliation (`reconcileInterruptedProvisioningRuns`)**:
   - Inspects provisioning runs interrupted in `PROVISIONING` / `VERIFYING` states and classifies each into safe actions: `RESUME_VERIFICATION`, `IDEMPOTENT_RETRY`, `ROLLBACK_ORPHANED_RESOURCES`, or `MANUAL_ESCALATION`.
6. **Interrupted CS-IIME Infrastructure Ledger Reconciliation (`reconcileInterruptedInfrastructureLedger`)**:
   - Reconciles `PENDING`, `EXECUTING`, or `VERIFYING` CS-IIME operations by mandating independent GCP read-back verification before deciding whether to finalize `VERIFIED`, retry idempotently, or mark `FAILED_REQUIRES_REMEDIATION`.
7. **Duplicate-Safe Background Job Recovery (`recoverJobsAndDeadLetters`)**:
   - Deduplicates interrupted/queued jobs by `idempotencyKey`, requeues safe recoverable jobs with incremented attempt counters, and quarantines poisoned jobs exceeding `maxAttempts` into a dead-letter disposition without double-charging or duplicating side effects.
8. **Dead-Letter Queue Replay Governance**:
   - Classifies dead-letter items by transient vs permanent error category and requires explicit operator approval before replaying non-idempotent failures.
9. **Post-Recovery Integrity & Audit-Chain Verification (`runPostRecoveryVerification`)**:
   - Validates database migration parity, tenant row count & RLS enforcement checks, and runs `TamperEvidentAuditService.verifyChain()` to confirm zero broken cryptographic hash links or tampered audit entries.
10. **Explicit Live Confirmation Registry (`PROPOSED_RECOVERY_OBJECTIVES.requiresLiveConfirmation`)**:
    - Tracks every Cloud SQL backup/HA/RTO parameter that remains unverified until live execution.

---

## 3. Controlled Live Isolated Restore Drill Procedure (`L3-GATE-06`)

**Status**: `NOT EXECUTED — BLOCKED BY BILLING`.

Once billing is restored and `curriculum-postgres-primary` is live:

1. **Pre-Drill Check**: Verify `gcloud sql backups list --instance=curriculum-postgres-primary --project=curious-subject-477114-e4` returns at least one `SUCCESSFUL` encrypted backup and `pointInTimeRecoveryEnabled: true`.
2. **Authorization**: Obtain dual-control Platform Admin MFA + PIAM approval referencing the drill change ticket.
3. **Isolated Clone / PITR Execution**: Restore/clone into an isolated non-production instance `curriculum-postgres-dr-verify` (NEVER targeting `curriculum-postgres-primary`). Record start and completion timestamps to measure actual RTO.
4. **Automated Post-Recovery Verification**:
   - Run `npm run db:migrate:status` against `curriculum-postgres-dr-verify` (verify all 64 migrations intact).
   - Run restricted-role RLS isolation checks across at least 2 synthetic tenants.
   - Run cryptographic audit-log chain verification (`verifyChain()`).
   - Reconcile any synthetic in-flight provisioning/CS-IIME/job records seeded prior to the PITR timestamp.
5. **Cleanup & Evidence Archival**:
   - Record measured RPO/RTO vs proposed `5m / 60m` targets and update this document with verified metrics.
   - Delete temporary `curriculum-postgres-dr-verify` instance via authorized `authorized_resource_deletion` CS-IIME operation and verify deletion via independent `GET`.
