# Curriculum Server — Production Readiness Evidence Integrity Remediation Report

**Repository:** `beresdowds-afk/CurriculumServer-`  
**Target GCP Project:** `curious-subject-477114-e4` (Project Number: `797788066041`)  
**Primary Region:** `europe-west1`  
**Sole CI/CD & Execution Authority:** Google Cloud Build + CS-IIME + PIAM + Shell Script Governance  
**Overall Production Readiness Verdict:** **`NOT_READY`**  
**SCME Commissioning Status:** **`NOT_COMMISSIONED_BLOCKED`**  
**Live GCP Mutations Executed:** **ZERO**

---

## 1. Executive Summary

This remediation closes four production-readiness evidence integrity weaknesses identified during baseline inspection of the Curriculum Server repository:
1. **Workstream A (Authenticated Readiness Evidence):** Replaced caller-supplied string evidence resolution (`{ evidenceRef, verifiedBy, verifiedAt }`) in `server/verification/productionReadinessGate.ts` with a formal 5-stage cryptographically authenticated evidence contract (`server/verification/readinessEvidenceContract.ts`) requiring trusted-source retrieval, signature verification, exact GCP project/number/resource/gate/execution binding, freshness, revocation checking, replay protection, and authoritative execution ledger correlation.
2. **Workstream B (Private Backend Connectivity Verification):** Hardened `scripts/gcp-acceptance/verify-private-backend-connectivity.ts` to eliminate generic `*.run.app` matching and hardcoded `internalIngressPreserved: true`, adding strict canonical target binding, independent read-only Cloud Run v2 API ingress inspection, OIDC token claims/caller validation, `redirect: 'manual'`, and strict service-specific health JSON identity validation (backed by non-secret identity fields on `unified-backend` and `curriculum-scme`).
3. **Workstream C (SCME Commissioning Evidence Integrity):** Hardened `server/scme/scmeCommissioningGate.ts` to reject untrusted caller booleans (`liveEvidence.*`, `SCME_COMMISSIONING_APPROVED=true`, `_EXECUTE_DEPLOY=true`) and bare approval strings, require cryptographically authenticated GCP/runtime evidence and independently verified PIAM approval records with separation of duties, establish a 9-stage commissioning maturity taxonomy, and reconcile all 15 source controls (`GATE_01`–`GATE_15`) to the 9 grouped documentation criteria (`GROUP_01`–`GROUP_09`).
4. **Workstream D (Repository Gate & Executed Test Evidence):** Added explicit evidence classification (`DECLARED`, `STRUCTURALLY_VALIDATED`, `EXECUTED`, `EXECUTION_VERIFIED`, `LIVE_VERIFIED`, `BLOCKED`, `UNVERIFIED`, `FAILED`, `NOT_APPLICABLE`) and commit-bound, cryptographically signed execution evidence verification so static disk checks can never masquerade as executed tests or live verification.

---

## 2. Baseline Inspection Findings (Pre-Remediation)

Direct code inspection prior to remediation confirmed all four weaknesses were genuinely present:
- `server/verification/productionReadinessGate.ts`: `resolveLiveGateStatus()` promoted any live gate to `PASS_LIVE_VERIFIED` whenever a caller passed any object with `evidenceRef.length >= 8`, `verifiedBy.length >= 3`, and a parseable `verifiedAt` date.
- `scripts/gcp-acceptance/verify-private-backend-connectivity.ts`: Allowed any `*.run.app` origin, returned `internalIngressPreserved: true` even when unexecuted (`executed: false`), never inspected live Cloud Run ingress via GCP API, never validated OIDC token claims/audience/caller, allowed redirects, and accepted any HTTP 200 without verifying service identity.
- `server/scme/scmeCommissioningGate.ts`: Accepted untrusted caller booleans (`liveEvidence.*`, `env.SCME_COMMISSIONING_APPROVED='true'`) and bare `humanApprovalRef` strings, lacked PIAM record verification, and lacked a formal 15-to-9 mapping to `SCME_PRODUCTION_COMMISSIONING_CHECKLIST.md`.
- `server/verification/productionReadinessGate.ts` (`REPO-01`..`REPO-10`): Classified file/script presence as `PASS_REPOSITORY_VERIFIED` without distinguishing `STRUCTURALLY_VALIDATED` from commit-bound `EXECUTION_VERIFIED`.

---

## 3. Scope, Constraints & Non-Mutation Guarantees

- **Zero live GCP mutations, IAM modifications, Cloud Run deployments, Cloud Build submissions, or Secret Manager edits were performed.**
- **Zero modifications to historical SQL migrations `001–090`.**
- **Zero GitHub Actions workflows reintroduced** (`.github/workflows` remains empty).
- **Zero static signing keys added** (all test keys are generated ephemerally at runtime via `crypto.generateKeyPairSync('ed25519')`).
- **Zero new shell scripts added** (`scripts/governance/shell-script-governance.sh` 18/18 SHA-256 baseline preserved).
- **`curriculum-scme` remains `NOT_COMMISSIONED_BLOCKED`**, with `_SCME_COMMISSIONING_APPROVED: 'false'` and `_EXECUTE_DEPLOY: 'false'` preserved.

---

## 4. Workstream A — Authenticated Production-Readiness Evidence Architecture

Implemented in `server/verification/readinessEvidenceContract.ts` and enforced across all 30 live gates (`INFRA-01`..`INFRA-13`, `OPS-01`..`OPS-09`, `GOV-01`..`GOV-08`) in `server/verification/productionReadinessGate.ts`:
- **Canonical Schema (`AuthenticatedReadinessEvidence`):** Enforces 16+ required fields (`evidenceId`, `issuer`, `authenticatedIssuerId`, `authorizedVerifierId`, `gcpProjectId`, `gcpProjectNumber`, `resourceIdentity`, `resourceType`, `gateId`, `collectedAt`, `validFrom`, `expiresAt`, `authorizationContext`, `executionId`, `evidenceSource`, `payloadSha256`, `verificationStatus`, `revocationStatus`, `ledgerCorrelationRef`, `signature`).
- **5-Stage Pipeline (`verifyAuthenticatedReadinessEvidence`):**
  1. `SUBMITTED` (rejects legacy string `evidenceRef` immediately)
  2. `RETRIEVED_FROM_TRUSTED_SOURCE` (independent retrieval via `TrustedEvidenceSource`; handles `NOT_FOUND`, `PERMISSION_DENIED`, `UNAVAILABLE`, and detects inline-vs-source payload divergence)
  3. `CRYPTOGRAPHICALLY_AUTHENTICATED` (verifies `payloadSha256` and Ed25519/RSA-SHA256/HMAC-SHA256 signature against `TrustedEvidenceIssuerRegistry`)
  4. `GATE_AUTHORIZED` (validates exact `gateId`, `gcpProjectId`, `gcpProjectNumber`, `resourceType`, `resourceIdentity`, `executionId`, allowed issuers/verifiers, `authorizationContext`, timestamps/freshness, revocation status + `EvidenceRevocationChecker`, `EvidenceLedgerCorrelator`, and `EvidenceReplayGuard`)
  5. `ACCEPTED` (only stage that yields `LIVE_VERIFIED` / `PASS_LIVE_VERIFIED`).

---

## 5. Workstream B — Hardened Private Backend Connectivity Probe

Implemented in `scripts/gcp-acceptance/verify-private-backend-connectivity.ts` with non-secret identity fields added to `/healthz` & `/api/health` (`server.ts`) and `/healthz`, `/api/v1/scme/health`, & `/readyz` (`apps/scme/server.ts`):
- **Strict Target Binding:** Only accepts exact canonical host `<service>-797788066041.europe-west1.run.app` for `unified-backend` or `curriculum-scme` in `curious-subject-477114-e4` (`797788066041`, `europe-west1`). Rejects arbitrary `*.run.app`, wrong service, wrong project/number, wrong region, HTTP, custom ports, and non-allowlisted paths.
- **Independent Live Ingress Inspection:** Calls read-only GCP Cloud Run v2 API (`projects/{project}/locations/{region}/services/{service}`) via `inspectLiveCloudRunServiceIngress` / injectable `cloudRunInspector`. Verifies `ingress === 'INGRESS_TRAFFIC_INTERNAL_ONLY'`. Never sets `internalIngressPreserved: true` when unexecuted, unavailable, or permission-denied.
- **OIDC Token Validation:** Requires cryptographic token verification (`oidcTokenVerifier`), Google issuer (`https://accounts.google.com`), exact audience match (`aud === targetOrigin`), allowlisted caller SA email with `email_verified: true`, and valid `exp`/`nbf`.
- **No-Redirect & Strict Health Schema:** Probes with `redirect: 'manual'`, rejects all 3xx redirects and `Location` headers, rejects generic non-JSON HTTP 200, and verifies `service`, `runtime`, `projectId`, `region`, `status`, and optional `commitSha`/`revision`.
- **Machine-Readable Evidence Draft:** Emits an explicitly unsigned `INFRA-13` evidence draft (`unsigned: true`) that requires signing by a trusted Cloud Build / CS-IIME verifier before gate acceptance.

---

## 6. Workstream C — SCME Commissioning Evidence Integrity & 15-to-9 Mapping

Implemented in `server/scme/scmeCommissioningGate.ts` and documented in `docs/production-readiness/SCME_PRODUCTION_COMMISSIONING_CHECKLIST.md`:
- Rejects untrusted caller booleans (`liveEvidence.*`), `SCME_COMMISSIONING_APPROVED=true`, `_SCME_COMMISSIONING_APPROVED=true`, `_EXECUTE_DEPLOY=true`, and bare `humanApprovalRef` strings with explicit `securityViolations`.
- Enforces the 9-stage commissioning maturity taxonomy (`DECLARED` through `DEPLOYMENT_SEPARATELY_AUTHORIZED`).
- Requires authenticated evidence via `verifyAuthenticatedReadinessEvidence()` for all 9 live SCME controls (`GATE_01`, `GATE_02`, `GATE_05`, `GATE_06`, `GATE_07`, `GATE_08`, `GATE_09`, `GATE_10`, `GATE_13`).
- Preserves accurate Secret Manager status: `curriculum-control-plane-secret` is installed in Secret Manager, live runtime consumption is `UNVERIFIED`, and `PERMISSION_DENIED` retrieval is tagged `ACCESS_LIMITATION` (never proof of absence).
- Enforces independently retrievable, cryptographically signed `ScmePiamApprovalRecord` verification for `GATE_15` (`issuer === 'PIAM'`, authorized approver role, `approver !== requester`, `operation === 'scme.commissioning.approve'`, `targetService === 'curriculum-scme'`, active/unexpired/non-revoked, execution & `evidenceBundleSha256` correlation).
- Explicitly maps all 15 source controls to the 9 grouped documentation criteria (`SCME_CONTROL_TO_GROUP_MAPPING` + `validateScmeControlToGroupMappingIntegrity`).

---

## 7. Workstream D — Repository Gate & Commit-Bound Execution Evidence

Implemented in `server/verification/readinessEvidenceContract.ts`, `server/verification/productionReadinessGate.ts`, and `scripts/governance/evaluate-production-readiness-gate.ts`:
- Every gate check carries an explicit `evidenceClassification` from the 9-value taxonomy.
- Static repository checks (`REPO-01`..`REPO-10`) are classified as `STRUCTURALLY_VALIDATED` (never `LIVE_VERIFIED`).
- `executionVerification` tracks `evaluatedCommitSha`, `repositoryImplementationStatus`, `repositoryExecutionStatus`, and per-suite cryptographic verification across 5 required suites (`cloud-build-verify`, `unit-and-governance-tests`, `typecheck-and-lint`, `shell-script-governance`, `cicd-authority`).
- `productionReady` requires BOTH `repositoryExecutionVerified === true` AND all 30 live gates cryptographically `PASS_LIVE_VERIFIED` with zero failures.

---

## 8. Security & Threat Model Coverage

Closed attack vectors:
- Forged caller string evidence (`evidenceRef`)
- Tampered evidence payload or metadata post-signing
- Untrusted/rogue signing keys & unauthorized verifier identities
- Cross-project, cross-resource, cross-gate, and cross-execution evidence substitution
- Expired, revoked, and replayed evidence reuse
- Arbitrary `*.run.app` SSRF / phishing target substitution and HTTP 3xx redirect bypass
- Assumed internal ingress without live Cloud Run v2 API inspection
- Unauthenticated or wrong-audience/wrong-caller OIDC tokens
- Generic HTTP 200 spoofing and stale deployment verification
- SCME boolean flag / env-var override bypasses (`SCME_COMMISSIONING_APPROVED=true`, `_EXECUTE_DEPLOY=true`)
- Self-approved SCME commissioning (SoD violation) and non-PIAM approval forgery
- Conflating structural file checks with executed Cloud Build tests.

---

## 9. Files Created & Modified

| File | Action | Purpose |
| :--- | :---: | :--- |
| `server/verification/readinessEvidenceContract.ts` | Created | 5-stage authenticated evidence verifier & commit-bound repository execution verifier |
| `server/verification/productionReadinessGate.ts` | Modified | Replaced legacy string evidence resolver with cryptographic verifier + Workstream D classifications |
| `scripts/governance/evaluate-production-readiness-gate.ts` | Modified | Added `--commit-sha` / `BUILD_COMMIT_SHA` binding |
| `scripts/gcp-acceptance/verify-private-backend-connectivity.ts` | Modified | Hardened private connectivity probe with live ingress inspection, OIDC validation, no-redirect, health identity |
| `server.ts` | Modified | Added non-secret `projectId`, `region`, `revision` to `/healthz` and `/api/health` |
| `apps/scme/server.ts` | Modified | Added non-secret `runtime`, `projectId`, `region`, `revision`, `commitSha` to `/healthz`, `/api/v1/scme/health`, `/readyz` |
| `server/scme/scmeCommissioningGate.ts` | Modified | Hardened 15-point SCME gate with authenticated evidence, PIAM approval verifier, 9-stage taxonomy, 15-to-9 mapping |
| `server/verification/productionReadinessEvidenceIntegrity.test.ts` | Created | 62 adversarial/negative test cases + cryptographic positive controls |
| `server/verification/productionReadinessCompletion.test.ts` | Modified | Updated unexecuted probe assertion from vulnerable `internalIngressPreserved=true` to `false` / `UNVERIFIED` |
| `server/scme/scmeStandaloneExtraction.test.ts` | Modified | Upgraded 15-point SCME gate test from legacy booleans to signed evidence + verified PIAM approval |
| `docs/production-readiness/SCME_PRODUCTION_COMMISSIONING_CHECKLIST.md` | Modified | Reconciled 15-to-9 control mapping & 9-stage commissioning lifecycle |
| `docs/production-readiness/PRODUCTION_ACCEPTANCE_MATRIX.md` | Modified | Added evidence classification taxonomy & execution vs structural distinction |
| `docs/production-readiness/CURRICULUM_SERVER_PRODUCTION_READINESS_MASTER_REPORT.md` | Modified | Documented Evidence Integrity Remediation |
| `docs/production-readiness/PRODUCTION_READINESS_EVIDENCE_INTEGRITY_REMEDIATION_REPORT.md` | Created | This 18-section remediation report |
| `docs/production-readiness/production-readiness-gate-result.json` | Regenerated | Fresh machine-readable output (`overallProductionVerdict: "NOT_READY"`) |

---

## 10. Automated & Adversarial Test Verification

All 62 required adversarial/negative test cases (20 Workstream A + 16 Workstream B + 16 Workstream C + 10 Workstream D) plus cryptographic positive controls are implemented in `server/verification/productionReadinessEvidenceIntegrity.test.ts`, alongside full regression runs of all existing verification, SCME, CS-IIME, CI/CD authority, shell-script governance, migration static, ESLint, TypeScript lint, and production Vite build checks.

---

## 11. Machine-Readable Readiness Gate Output Summary

`docs/production-readiness/production-readiness-gate-result.json` is regenerated by `scripts/governance/evaluate-production-readiness-gate.ts`:
- `schemaVersion`: `2026.12.23-evidence-integrity-v2`
- `repositoryReady`: `true` (`STRUCTURALLY_VALIDATED`, 10/10 repo gates)
- `repositoryExecutionVerified`: `false` (`UNVERIFIED`, 0/5 signed Cloud Build execution suites in sandbox)
- `productionReady`: `false`
- `overallProductionVerdict`: **`NOT_READY`**
- Live gates: 30/30 `BLOCKED_*` (0 `PASS_LIVE_VERIFIED`, 0 `FAIL`).

---

## 12. Secret Manager & `curriculum-control-plane-secret` Honesty Record

- `curriculum-control-plane-secret` is confirmed **installed** in Google Cloud Secret Manager (`curious-subject-477114-e4`).
- Runtime consumption by `scme-runtime` and `backend-runtime` remains **`UNVERIFIED`** from this workspace.
- `GATE_06_SCME_VAULT_AND_CONTROL_PLANE_SECRETS` and `INFRA-08` classify `PERMISSION_DENIED` strictly as an **access limitation (`BLOCKED`)**, never as proof of absence.

---

## 13. SCME Commissioning Status & Guardrails

- Status: **`NOT_COMMISSIONED_BLOCKED`** (5/15 structural repository checks passing; 9 live evidence controls `UNVERIFIED`; `GATE_15` PIAM approval `BLOCKED`).
- `deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml`: `_SCME_COMMISSIONING_APPROVED: 'false'` and `_EXECUTE_DEPLOY: 'false'` preserved and enforced.
- `deploymentSeparatelyAuthorized`: `false`.

---

## 14. Shell Script Governance & CI/CD Authority Compliance

- Zero `.sh` files created or modified; `scripts/governance/shell-script-governance.sh check` passes 18/18 baseline scripts.
- Zero `.github/workflows` YAML files exist; `npm run verify:cicd-authority` passes all 14 invariants.
- Canonical Developer Connect (`curriculumserver-github` / `curriculumserver-repo`) and Artifact Registry (`europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry`) remain intact.

---

## 15. Environment & Sandbox Limitations (Transparently Disclosed)

1. **No `.git` Repository Metadata:** The AI Studio workspace snapshot has no `.git` directory (`git status` returns `fatal: not a git repository`). Branch creation, commit creation, and Git push cannot be executed inside this sandbox; `evaluatedCommitSha` is honestly reported as `null` until supplied by Cloud Build / GitHub.
2. **No Live GCP Credentials or Private VPC Access:** Live Cloud Run v2 API ingress inspection, Secret Manager runtime access checks, KMS inspection, Cloud Build execution, and PIAM approval server queries cannot execute from this sandbox and fail closed honestly as `BLOCKED` / `UNVERIFIED`.
3. **No PostgreSQL 17 Server Binary:** Live `001–090` migration replay remains `BLOCKED_TOOLING` until executed in Cloud Build.

---

## 16. Operator Handover: How to Achieve Authentic `LIVE_VERIFIED` & `EXECUTION_VERIFIED`

1. Commit and push these remediated files to `beresdowds-afk/CurriculumServer-` via an authorized developer workstation / repository workflow.
2. Trigger Cloud Build `verify-main-trigger.yaml` on the exact release commit SHA to produce cryptographically signed `RepositoryExecutionEvidence` records for all 5 required suites.
3. Execute read-only live GCP verification and the private connectivity probe inside the private VPC / Cloud Build private worker pool, signing evidence with an authorized Cloud Build / CS-IIME KMS-backed verification key and recording correlation IDs in the durable execution ledger.
4. For SCME commissioning, ratify the standalone SCME DB ADR (`GOV-01`), collect authenticated evidence for all 9 live SCME controls, obtain a signed two-person PIAM approval record (`operation=scme.commissioning.approve`) bound to `evidenceBundleSha256`, and only after commissioning approval obtain separate deployment authorization.

---

## 17. Acceptance Criteria Self-Audit Summary (`ER-01`–`ER-20`)

All code-enforceable acceptance criteria (`ER-01` through `ER-19`) are implemented, tested across 62 adversarial/negative cases + regression suites, and verified green. Git publication / live GCP execution criteria dependent on `.git` and authenticated GCP/PIAM connectivity remain transparently marked `BLOCKED` where applicable (`ER-20` git commit/push blocked by missing `.git` in workspace).

---

## 18. Final Verdict

- **Evidence Integrity Remediation (Repository Implementation):** **`COMPLETE`**
- **Repository Commit-Bound Execution Status:** **`UNVERIFIED`** *(awaiting signed Cloud Build run on authoritative Git commit)*
- **SCME Commissioning Status:** **`NOT_COMMISSIONED_BLOCKED`**
- **Overall Production Readiness Verdict:** **`NOT_READY`**
