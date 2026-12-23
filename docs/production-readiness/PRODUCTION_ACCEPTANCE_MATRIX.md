# Production Acceptance Matrix

**Machine-Enforced Gate Evaluator:** `server/verification/productionReadinessGate.ts`  
**Authenticated Evidence Contract:** `server/verification/readinessEvidenceContract.ts`  
**Machine-Readable Result:** `docs/production-readiness/production-readiness-gate-result.json`  
**Gate Status Vocabulary:** `PASS_REPOSITORY_VERIFIED` | `PASS_LIVE_VERIFIED` | `FAIL` | `BLOCKED_LIVE_AUTHORIZATION` | `BLOCKED_PREREQUISITE` | `BLOCKED_TOOLING` | `BLOCKED_ARCHITECTURE_DECISION` | `PENDING` | `NOT_APPLICABLE`  
**Evidence Classification Vocabulary:** `DECLARED` | `STRUCTURALLY_VALIDATED` | `EXECUTED` | `EXECUTION_VERIFIED` | `LIVE_VERIFIED` | `BLOCKED` | `UNVERIFIED` | `FAILED` | `NOT_APPLICABLE`

> **Evidence Integrity Invariants:**
> 1. `DECLARED` and `STRUCTURALLY_VALIDATED` repository checks NEVER auto-promote to `EXECUTED`, `EXECUTION_VERIFIED`, or `LIVE_VERIFIED`.
> 2. Caller-supplied strings (`{ evidenceRef, verifiedBy, verifiedAt }`) are unconditionally rejected (`FAIL`). Every `PASS_LIVE_VERIFIED` status requires passing all 5 stages (`SUBMITTED -> RETRIEVED_FROM_TRUSTED_SOURCE -> CRYPTOGRAPHICALLY_AUTHENTICATED -> GATE_AUTHORIZED -> ACCEPTED`) against `curious-subject-477114-e4` (`797788066041`) with authoritative execution ledger correlation.
> 3. Repository execution verification (`EXECUTION_VERIFIED`) requires commit-bound, repository-bound, cryptographically signed Cloud Build / test execution records for all 5 required suites.
> 4. Permission-denied or unavailable verification sources always fail closed as `BLOCKED_*` / `UNVERIFIED`.

---

## 1. Domain Summary (40 Machine-Enforced Gates)

| Gate Domain | Total Gates | `PASS_REPOSITORY_VERIFIED` | `PASS_LIVE_VERIFIED` | `FAIL` | `BLOCKED_*` | Evidence Classification | Domain Ready |
| :--- | :-: | :-: | :-: | :-: | :-: | :---: | :---: |
| Repository Gates (`REPO-01`..`REPO-10`) | 10 | 10 | 0 | 0 | 0 | `STRUCTURALLY_VALIDATED` | **STRUCTURAL ONLY** *(Execution: `UNVERIFIED`)* |
| Infrastructure Gates (`INFRA-01`..`INFRA-13`) | 13 | 0 | 0 | 0 | 13 | `BLOCKED` | **NO** |
| Operational Gates (`OPS-01`..`OPS-09`) | 9 | 0 | 0 | 0 | 9 | `BLOCKED` | **NO** |
| Governance Gates (`GOV-01`..`GOV-08`) | 8 | 0 | 0 | 0 | 8 | `BLOCKED` | **NO** |
| **TOTAL** | **40** | **10** | **0** | **0** | **30** | **Repo Structural / Live Blocked** | **OVERALL: `NOT_READY`** |

---

## 2. Detailed Gate Matrix

| Gate ID | Domain | Requirement | Status | Evidence Classification | Blocking | Owner |
| :--- | :--- | :--- | :---: | :---: | :---: | :--- |
| `REPO-01` | Repository | Source integrity & 0 `.github/workflows` files | `PASS_REPOSITORY_VERIFIED` | `STRUCTURALLY_VALIDATED` | Yes | DevSecOps |
| `REPO-02` | Repository | Build, typecheck, lint & verification scripts complete | `PASS_REPOSITORY_VERIFIED` | `STRUCTURALLY_VALIDATED` *(until commit-bound execution evidence verified)* | Yes | Platform Engineering |
| `REPO-03` | Repository | Canonical Migration Registry `001–090`, v`2026.12.20-m090` | `PASS_REPOSITORY_VERIFIED` | `STRUCTURALLY_VALIDATED` | Yes | Database Engineering |
| `REPO-04` | Repository | Shell Script Governance 18/18 SHA-256 baseline integrity | `PASS_REPOSITORY_VERIFIED` | `STRUCTURALLY_VALIDATED` | Yes | Security & DevSecOps |
| `REPO-05` | Repository | Cloud Build pipelines & trigger governance contracts | `PASS_REPOSITORY_VERIFIED` | `STRUCTURALLY_VALIDATED` | Yes | DevSecOps |
| `REPO-06` | Repository | Cloud Build 21-key substitution binding & tamper protection | `PASS_REPOSITORY_VERIFIED` | `STRUCTURALLY_VALIDATED` | Yes | Security Engineering |
| `REPO-07` | Repository | Cloud Run manifests & internal-ingress boundary preserved | `PASS_REPOSITORY_VERIFIED` | `STRUCTURALLY_VALIDATED` | Yes | Cloud Infrastructure |
| `REPO-08` | Repository | SCME commissioning deployment gate fail-closed (15-to-9 mapped) | `PASS_REPOSITORY_VERIFIED` | `STRUCTURALLY_VALIDATED` | Yes | Security Architecture |
| `REPO-09` | Repository | Machine-readable GCP API & dependency inventories honest | `PASS_REPOSITORY_VERIFIED` | `STRUCTURALLY_VALIDATED` | Yes | Platform Engineering |
| `REPO-10` | Repository | 12 authoritative production-readiness deliverables complete | `PASS_REPOSITORY_VERIFIED` | `STRUCTURALLY_VALIDATED` | Yes | Release Engineering |
| `INFRA-01` | Infrastructure | Live GCP API enablement & functional verification | `BLOCKED_LIVE_AUTHORIZATION` | `BLOCKED` | Yes | GCP Operations |
| `INFRA-02` | Infrastructure | Live least-privilege IAM policy audit | `BLOCKED_LIVE_AUTHORIZATION` | `BLOCKED` | Yes | Security & IAM |
| `INFRA-03` | Infrastructure | Live runtime/CI service identities (0 static keys) | `BLOCKED_LIVE_AUTHORIZATION` | `BLOCKED` | Yes | Security & IAM |
| `INFRA-04` | Infrastructure | Live Artifact Registry `curriculum-registry` digests | `BLOCKED_LIVE_AUTHORIZATION` | `BLOCKED` | Yes | DevSecOps |
| `INFRA-05` | Infrastructure | Core Cloud Run services live deployment & verify | `BLOCKED_LIVE_AUTHORIZATION` | `BLOCKED` | Yes | Cloud Infrastructure |
| `INFRA-06` | Infrastructure | Provisioning Agent & 3 Provisioning Cloud Run Jobs | `BLOCKED_PREREQUISITE` | `BLOCKED` | Yes | Provisioning Engineering |
| `INFRA-07` | Infrastructure | Cloud Workflows provisioning orchestration | `BLOCKED_PREREQUISITE` | `BLOCKED` | Yes | Provisioning Engineering |
| `INFRA-08` | Infrastructure | Live Secret Manager consumption (`curriculum-control-plane-secret` installed; runtime access unverified) | `BLOCKED_LIVE_AUTHORIZATION` | `BLOCKED` | Yes | Security & SCME |
| `INFRA-09` | Infrastructure | Live Cloud KMS signing & SCME master-key permissions | `BLOCKED_LIVE_AUTHORIZATION` | `BLOCKED` | Yes | Security & SCME |
| `INFRA-10` | Infrastructure | Live VPC networking, egress & private service access | `BLOCKED_LIVE_AUTHORIZATION` | `BLOCKED` | Yes | GCP Networking |
| `INFRA-11` | Infrastructure | Live custom domains & managed TLS certificates | `BLOCKED_LIVE_AUTHORIZATION` | `BLOCKED` | Yes | GCP Networking |
| `INFRA-12` | Infrastructure | Live PostgreSQL 17 replay (`001–090`), RLS & SCME DB ADR | `BLOCKED_TOOLING` | `BLOCKED` | Yes | Database & Architecture |
| `INFRA-13` | Infrastructure | Private internal-ingress connectivity probe (`unified-backend`, `curriculum-scme`) with independent Cloud Run v2 API ingress inspection | `BLOCKED_LIVE_AUTHORIZATION` | `BLOCKED` | Yes | GCP Networking & SRE |
| `OPS-01`..`OPS-09` | Operational | Monitoring, alerts, backups, PITR restore, rollback, IR, on-call, PIAM deployment approval, 72h soak | `BLOCKED_LIVE_AUTHORIZATION` | `BLOCKED` | Yes | SRE / Ops / Release |
| `GOV-01` | Governance | Standalone `curriculum-scme` DB architecture ADR ratified | `BLOCKED_ARCHITECTURE_DECISION` | `BLOCKED` | Yes | Architecture Governance |
| `GOV-02`..`GOV-08` | Governance | Live PIAM handshake, CS-IIME live lease, Shell Gov live run, human approvals, trigger protection, durable PG ledger, independent verify & rollback | `BLOCKED_LIVE_AUTHORIZATION` | `BLOCKED` | Yes | Security / Governance / DevSecOps |

---

## 3. Verdicts

- **Repository Structural Verdict:** **`REPOSITORY_IMPLEMENTATION_COMPLETE`** (`STRUCTURALLY_VALIDATED`)
- **Repository Commit-Bound Execution Verdict:** **`UNVERIFIED`** *(requires signed Cloud Build execution evidence bound to exact Git commit SHA)*
- **Overall Production Acceptance Verdict:** **`NOT_READY`**
