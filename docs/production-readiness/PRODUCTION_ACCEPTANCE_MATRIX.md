# Production Acceptance Matrix

**Machine-Enforced Gate Evaluator:** `server/verification/productionReadinessGate.ts`  
**Machine-Readable Result:** `docs/production-readiness/production-readiness-gate-result.json`  
**Approved Status Vocabulary:** `PASS_REPOSITORY_VERIFIED` | `PASS_LIVE_VERIFIED` | `FAIL` | `BLOCKED_LIVE_AUTHORIZATION` | `BLOCKED_PREREQUISITE` | `BLOCKED_TOOLING` | `BLOCKED_ARCHITECTURE_DECISION` | `PENDING` | `NOT_APPLICABLE`

> **Invariant:** A `PASS_REPOSITORY_VERIFIED` status NEVER automatically promotes to `PASS_LIVE_VERIFIED`. Missing, unverified, or permission-denied conditions ALWAYS fail closed.

---

## 1. Domain Summary (40 Machine-Enforced Gates)

| Gate Domain | Total Gates | `PASS_REPOSITORY_VERIFIED` | `PASS_LIVE_VERIFIED` | `FAIL` | `BLOCKED_*` | Domain Ready |
| :--- | :-: | :-: | :-: | :-: | :-: | :---: |
| Repository Gates (`REPO-01`..`REPO-10`) | 10 | 10 | 0 | 0 | 0 | **YES (Repo Only)** |
| Infrastructure Gates (`INFRA-01`..`INFRA-13`) | 13 | 0 | 0 | 0 | 13 | **NO** |
| Operational Gates (`OPS-01`..`OPS-09`) | 9 | 0 | 0 | 0 | 9 | **NO** |
| Governance Gates (`GOV-01`..`GOV-08`) | 8 | 0 | 0 | 0 | 8 | **NO** |
| **TOTAL** | **40** | **10** | **0** | **0** | **30** | **OVERALL: `NOT_READY`** |

---

## 2. Detailed Gate Matrix

| Gate ID | Domain | Requirement | Status | Blocking | Owner |
| :--- | :--- | :--- | :---: | :---: | :--- |
| `REPO-01` | Repository | Source integrity & 0 `.github/workflows` files | `PASS_REPOSITORY_VERIFIED` | Yes | DevSecOps |
| `REPO-02` | Repository | Build, typecheck, lint & verification scripts complete | `PASS_REPOSITORY_VERIFIED` | Yes | Platform Engineering |
| `REPO-03` | Repository | Canonical Migration Registry `001–090`, v`2026.12.20-m090` | `PASS_REPOSITORY_VERIFIED` | Yes | Database Engineering |
| `REPO-04` | Repository | Shell Script Governance 18/18 SHA-256 baseline integrity | `PASS_REPOSITORY_VERIFIED` | Yes | Security & DevSecOps |
| `REPO-05` | Repository | Cloud Build pipelines & trigger governance contracts | `PASS_REPOSITORY_VERIFIED` | Yes | DevSecOps |
| `REPO-06` | Repository | Cloud Build 21-key substitution binding & tamper protection | `PASS_REPOSITORY_VERIFIED` | Yes | Security Engineering |
| `REPO-07` | Repository | Cloud Run manifests & internal-ingress boundary preserved | `PASS_REPOSITORY_VERIFIED` | Yes | Cloud Infrastructure |
| `REPO-08` | Repository | SCME commissioning deployment gate fail-closed | `PASS_REPOSITORY_VERIFIED` | Yes | Security Architecture |
| `REPO-09` | Repository | Machine-readable GCP API & dependency inventories honest | `PASS_REPOSITORY_VERIFIED` | Yes | Platform Engineering |
| `REPO-10` | Repository | 12 authoritative production-readiness deliverables complete | `PASS_REPOSITORY_VERIFIED` | Yes | Release Engineering |
| `INFRA-01` | Infrastructure | Live GCP API enablement & functional verification | `BLOCKED_LIVE_AUTHORIZATION` | Yes | GCP Operations |
| `INFRA-02` | Infrastructure | Live least-privilege IAM policy audit | `BLOCKED_LIVE_AUTHORIZATION` | Yes | Security & IAM |
| `INFRA-03` | Infrastructure | Live runtime/CI service identities (0 static keys) | `BLOCKED_LIVE_AUTHORIZATION` | Yes | Security & IAM |
| `INFRA-04` | Infrastructure | Live Artifact Registry `curriculum-registry` digests | `BLOCKED_LIVE_AUTHORIZATION` | Yes | DevSecOps |
| `INFRA-05` | Infrastructure | Core Cloud Run services live deployment & verify | `BLOCKED_LIVE_AUTHORIZATION` | Yes | Cloud Infrastructure |
| `INFRA-06` | Infrastructure | Provisioning Agent & 3 Provisioning Cloud Run Jobs | `BLOCKED_PREREQUISITE` | Yes | Provisioning Engineering |
| `INFRA-07` | Infrastructure | Cloud Workflows provisioning orchestration | `BLOCKED_PREREQUISITE` | Yes | Provisioning Engineering |
| `INFRA-08` | Infrastructure | Live Secret Manager consumption (`curriculum-control-plane-secret`, etc.) | `BLOCKED_LIVE_AUTHORIZATION` | Yes | Security & SCME |
| `INFRA-09` | Infrastructure | Live Cloud KMS signing & SCME master-key permissions | `BLOCKED_LIVE_AUTHORIZATION` | Yes | Security & SCME |
| `INFRA-10` | Infrastructure | Live VPC networking, egress & private service access | `BLOCKED_LIVE_AUTHORIZATION` | Yes | GCP Networking |
| `INFRA-11` | Infrastructure | Live custom domains & managed TLS certificates | `BLOCKED_LIVE_AUTHORIZATION` | Yes | GCP Networking |
| `INFRA-12` | Infrastructure | Live PostgreSQL 17 replay (`001–090`), RLS & SCME DB ADR | `BLOCKED_TOOLING` | Yes | Database & Architecture |
| `INFRA-13` | Infrastructure | Private internal-ingress connectivity probe (`unified-backend`, `curriculum-scme`) | `BLOCKED_LIVE_AUTHORIZATION` | Yes | GCP Networking & SRE |
| `OPS-01`..`OPS-09` | Operational | Monitoring, alerts, backups, PITR restore, rollback, IR, on-call, deployment approval, 72h soak | `BLOCKED_LIVE_AUTHORIZATION` | Yes | SRE / Ops / Release |
| `GOV-01` | Governance | Standalone `curriculum-scme` DB architecture ADR ratified | `BLOCKED_ARCHITECTURE_DECISION` | Yes | Architecture Governance |
| `GOV-02`..`GOV-08` | Governance | Live PIAM handshake, CS-IIME live lease, Shell Gov live run, human approvals, trigger protection, durable PG ledger, independent verify & rollback | `BLOCKED_LIVE_AUTHORIZATION` | Yes | Security / Governance / DevSecOps |

---

## 3. Verdicts
- **Repository Verdict:** **`REPOSITORY_IMPLEMENTATION_COMPLETE`**
- **Overall Production Acceptance Verdict:** **`NOT_READY`**
