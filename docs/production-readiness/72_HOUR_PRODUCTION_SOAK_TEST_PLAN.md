# 72-Hour Continuous Production Soak Test Plan

**Status:** `BLOCKED_LIVE_AUTHORIZATION` (Executes only after Batches A–D of `LIVE_GCP_OPERATOR_HANDOVER.md` succeed in `curious-subject-477114-e4` / `europe-west1`)  
**Owner:** SRE & Release Engineering

---

## 1. Entry Criteria
1. All 10 Repository Gates pass (`REPO-01`..`REPO-10`).
2. Ephemeral PG17 acceptance (`001–090` + Forced RLS) verified `PASS_LIVE_VERIFIED` on Cloud Build.
3. Core services (`unified-backend` internal, `curriculum-server`, `curriculum-flow`) deployed via Cloud Build triggers with verified immutable Artifact Registry digests.
4. Cloud Monitoring dashboards, alerting policies, and on-call escalation confirmed live (`OPS-01`, `OPS-02`, `OPS-06`, `OPS-07`).

## 2. 72-Hour Continuous Observation Windows & Exit SLOs

| Metric / Verification Check | Target SLO / Pass Threshold | Measurement Source |
| :--- | :--- | :--- |
| Service Availability (`curriculum-server`, `curriculum-flow`, `unified-backend`) | `>= 99.9%` over 72 continuous hours | Cloud Monitoring uptime & private VPC probes |
| HTTP 5xx Error Rate | `< 0.5%` sustained (zero P0/P1 incidents) | Cloud Run request metrics & Cloud Logging |
| API Latency (`unified-backend` P95) | `<= 800ms` (non-AI endpoints) | Cloud Monitoring Cloud Run latency histograms |
| Database Connection Budget (`unified-backend` -> Supavisor) | Zero connection exhaustion, zero leaked `idle_in_transaction` > 60s | Supabase / PostgreSQL `pg_stat_activity` telemetry |
| Memory & Container Stability | Zero OOM kills, zero crash-looping revisions | Cloud Run container memory & restart metrics |
| CS-TAME Multi-Replica Lease & Audit Integrity | Zero duplicate worker leases; `verifyAuditChain()` 100% valid | CS-IIME / CS-TAME durable ledger & KMS signature logs |
| Security & Internal Ingress Posture | Zero unauthenticated 200s on internal services; zero secret leakage in logs | Cloud Logging security queries + private probe script |

## 3. Mandatory Drills During the 72-Hour Window
- **Hour 24 — Isolated Backup & PITR Verification (`OPS-04`):** Clone into isolated non-production target; measure actual RPO/RTO; verify schema `001–090`, Forced RLS, and audit hash chain; destroy temporary clone.
- **Hour 48 — Non-Disruptive Cloud Run Revision Rollback Drill (`OPS-05`):** Shift 10% -> 100% rollback to previous verified revision on staging/canary and restore; capture exact rollback duration and audit trail.
- **Hour 72 — Final Sign-Off:** Feed signed evidence references into `evaluateProductionReadinessGate({ liveEvidence })` to close `OPS-01`..`OPS-09` before full production cutover sign-off.
