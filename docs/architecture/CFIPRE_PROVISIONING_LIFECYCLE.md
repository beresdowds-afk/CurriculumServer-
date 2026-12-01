# CFIPRE Provisioning Lifecycle, Contracts & Governance

## 1. End-to-End Execution Chain
1. Request submission (`POST /api/v1/cfipre/provisioning/requests`) derives `tenantId` from verified session (never browser override) and runs readiness evaluation.
2. Contract planning (`POST /api/v1/cfipre/provisioning/requests/:requestId/plan`) evaluates IIAPE architecture, generates Secret-Manager-reference-only configuration, resolves migrations/scripts, and seals an immutable `CfipreProvisioningContractV1` with deterministic SHA-256 `contractHash`.
3. Any change to features, versions, deployment target, region, database/storage strategy, or privileged flags mints a new `contractVersion` and new `contractHash`.
4. Execution (`POST /api/v1/cfipre/provisioning/requests/:requestId/submit`) verifies:
   - Contract SHA-256 integrity (`CONTRACT_HASH_MISMATCH` on tampering).
   - Independent PIAM approval via `server/piamVerificationAdapter.ts` **only** for privileged operations (`gcp_project_creation`, `cloud_billing_association`, `privileged_payment_provider_onboarding`, `production_infrastructure_apply`) with exact `contractHash` binding, separation of duties, MFA assurance, and one-time consumption (`PIAM_APPROVAL_REPLAYED` on reuse).
   - Autonomous progression without artificial human gates for ordinary school-instance feature provisioning.
   - Idempotent resource key registration (prevents duplicate infrastructure resources on resume).
   - Complete activation gate verification before transitioning to `ACTIVE`; any failed gate holds the run in `INACTIVE_FAILED` (`active: false`).
5. Lifecycle reconciliation (`POST /api/v1/cfipre/provisioning/runs/:runId/reconcile`) re-evaluates activation gates when missing verification evidence is supplied.
